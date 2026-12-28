'use strict';
/**
 * Reconciliation (`simpilot cleanup`, run every 30 s by launchd): abandoned leases, crashed preparations,
 * stale queue tickets and locks, idle shutdown, deferred shutdown, pressure relief, missing devices.
 *
 * planReconcile() is pure (state in, actions out) so `cleanup --dry-run` shows exactly what would happen.
 * Rules that protect running work:
 *  - a simulator referenced by any host process (xcodebuild, maestro, agent-device runner, simctl …) is never
 *    shut down or re-leased; an expired lease with such activity is extended instead of recovered
 *  - processes are never killed
 *  - only pool UDIDs from config.json are ever touched
 *  - every action is a compare-and-set against the state it was planned from: a heartbeat, hand-over, new lock
 *    holder or new lease that lands between planning and applying makes the action a no-op
 *  - when the host cannot be observed (simctl/ps failing) the pass aborts before planning anything
 */
const crypto = require('node:crypto');
const { tx, event } = require('./db');
const host = require('./host');
const resources = require('./resources');
const slots = require('./slots');
const lease = require('./lease');
const { eligible } = require('./scheduler');

function gather(db, cfg) {
  const obs = lease.observe(cfg);
  slots.syncSlots(db, cfg);
  return {
    now: Date.now(), cfg, ...obs,
    rows: lease.poolRows(db, cfg),
    tickets: db.prepare('SELECT * FROM queue ORDER BY id').all().map(t => ({ ...t, req: JSON.parse(t.req) })),
    locks: db.prepare('SELECT * FROM locks').all(),
    alive: (pid, start) => host.isAlive(pid, start, obs.procs),
  };
}

function planReconcile(st) {
  const { now, cfg, rows, live, refs, tickets, locks, pressure, alive } = st;
  const acts = [];
  const sec = s => s * 1000;

  for (const l of locks) {
    const why = slots.lockStaleReason(l, now, alive);
    if (why) acts.push({ kind: 'reclaim-lock', name: l.name, token: l.token, expiresAt: l.expires_at, why });
  }
  for (const t of tickets) {
    const dead = !alive(t.pid, t.pid_start), stale = t.state === 'waiting' && now - t.polled_at > sec(cfg.queue.staleSec);
    if (dead || stale) acts.push({ kind: 'expire-ticket', id: t.id, polledAt: t.polled_at, why: dead ? `waiter pid ${t.pid} gone` : 'waiter stopped polling' });
  }
  // a waiter keeps a slot warm only if it could be given that slot: an idle iPad must not hold capacity for an iPhone request
  const wanted = r => tickets.some(t => t.state === 'waiting' && t.req.fingerprint === r.profile_fp && eligible([r], live, t.req).length);
  const relief = resources.reliefNeeded(cfg, pressure);

  // snapshot of the lease a free-lease action was planned from (compare-and-set in applyActions)
  const leaseSeen = r => ({ heartbeatAt: r.heartbeat_at ?? null, phase: r.phase ?? null, ownerPid: r.owner_pid ?? null });
  const idleSeen = r => ({ lastUsedAt: r.last_used_at ?? null, bootedAt: r.booted_at ?? null });
  const capacityCands = [];

  for (const r of rows) {
    const dev = live[r.udid]; const busy = refs[r.udid] || [];
    if (r.state === 'reserved') {
      const ownerDead = !!r.owner_pid && !alive(r.owner_pid, r.owner_start);
      if (r.phase !== 'ready') {                          // preparing / shutting down: tied to a live process
        if (r.pid_strict && ownerDead && busy.length) { acts.push({ kind: 'skip', udid: r.udid, name: r.name, why: `${r.phase} interrupted; waiting for orphaned ${[...new Set(busy.map(b => b.kind))].join(', ')} to finish` }); continue; }
        if (r.pid_strict && ownerDead) acts.push({ kind: 'free-lease', udid: r.udid, name: r.name, token: r.token, seen: leaseSeen(r), why: `${r.phase || 'prepare'} interrupted: pid ${r.owner_pid} gone`, unknownProfile: r.phase === 'switching' });
        continue;
      }
      let why = null;
      if (r.pid_strict && ownerDead && now - (r.heartbeat_at || 0) > sec(cfg.lease.ownerGraceSec)) why = `owner pid ${r.owner_pid} gone`;
      else if (now - (r.heartbeat_at || 0) > sec(r.lease_ttl_sec || cfg.lease.ttlSec)) why = `no heartbeat for ${Math.round((now - (r.heartbeat_at || 0)) / 1000)}s (ttl ${r.lease_ttl_sec || cfg.lease.ttlSec}s)`;
      if (!why) continue;
      if (busy.length) acts.push({ kind: 'extend-lease', udid: r.udid, name: r.name, token: r.token, why: `${why}, but still in use by ${[...new Set(busy.map(b => b.kind))].join(', ')}` });
      else acts.push({ kind: 'free-lease', udid: r.udid, name: r.name, token: r.token, seen: leaseSeen(r), why: `abandoned: ${why}` });
      continue;
    }
    if (r.state !== 'free') continue;
    if (!dev) { acts.push({ kind: 'quarantine', udid: r.udid, name: r.name, why: 'device missing from simctl' }); continue; }   // (listing succeeded: gather throws otherwise)
    const booted = dev.state === 'Booted';
    if (!booted) { if (r.pending_shutdown) acts.push({ kind: 'clear-pending', udid: r.udid, name: r.name, why: 'already shut down' }); continue; }
    if (!r.booted_at) { acts.push({ kind: 'note-boot', udid: r.udid, name: r.name, why: 'booted outside SimPilot; idle timer starts now' }); continue; }
    if (busy.length) { acts.push({ kind: 'skip', udid: r.udid, name: r.name, why: `in use by ${[...new Set(busy.map(b => b.kind))].join(', ')}` }); continue; }
    const uptime = now - r.booted_at;
    const idleFor = now - Math.max(r.last_used_at || 0, r.booted_at);
    if (uptime < sec(cfg.idle.minUptimeSec)) continue;
    const seen = idleSeen(r);
    if (r.pending_shutdown) { acts.push({ kind: 'shutdown', udid: r.udid, name: r.name, seen, why: 'deferred shutdown (host processes gone)' }); continue; }
    if (relief) { acts.push({ kind: 'shutdown', udid: r.udid, name: r.name, seen, why: `pressure relief: ${relief}`, relief: true }); continue; }
    if (idleFor >= sec(cfg.idle.shutdownAfterSec) && !wanted(r)) { acts.push({ kind: 'shutdown', udid: r.udid, name: r.name, seen, why: `idle ${Math.round(idleFor / 1000)}s` }); continue; }
    capacityCands.push(r);
    if (wanted(r)) acts.push({ kind: 'skip', udid: r.udid, name: r.name, why: 'kept warm: a waiting request wants this profile' });
  }

  // Capacity: simulators started outside SimPilot (the developer's own, Xcode clones) can push the machine over
  // maxConcurrentSimulators. Bring it back by shutting down idle, unreferenced pool simulators (least recently used
  // first, warm-for-a-waiter last). Leased slots and non-pool simulators are never touched.
  if (st.bootedCount != null) {
    let over = st.bootedCount - acts.filter(a => a.kind === 'shutdown').length - cfg.maxConcurrentSimulators;
    const order = capacityCands.sort((a, b) => (wanted(a) ? 1 : 0) - (wanted(b) ? 1 : 0)
      || (a.last_used_at || 0) - (b.last_used_at || 0));
    for (const r of order) {
      if (over <= 0) break;
      const i = acts.findIndex(a => a.kind === 'skip' && a.udid === r.udid); if (i >= 0) acts.splice(i, 1);
      acts.push({ kind: 'shutdown', udid: r.udid, name: r.name, seen: idleSeen(r), why: `over capacity: ${st.bootedCount} running > max ${cfg.maxConcurrentSimulators}` });
      over--;
    }
  }
  return acts;
}

/**
 * Apply planned actions. Each one re-checks, in the same statement, the state it was planned from (`seen`,
 * lock token, ticket poll time); if anything changed in between, the action is skipped, never forced.
 * onStep() is called before each action (the reconcile lock is refreshed there); returning false stops the pass.
 */
function applyActions(db, cfg, acts, { log = () => {}, onStep = () => true } = {}) {
  const done = [];
  for (const a of acts) {
    if (a.kind !== 'skip' && onStep() === false) { log('reconcile lock lost; stopping this pass'); break; }
    try {
      switch (a.kind) {
        case 'reclaim-lock': {
          // only the exact lock that was judged stale: a new holder of the same name is never deleted
          const r = db.prepare('DELETE FROM locks WHERE name=? AND token=? AND expires_at IS ?').run(a.name, a.token ?? null, a.expiresAt ?? null);
          if (r.changes) event(db, null, 'lock-reclaimed', a); else a.skipped = 'lock changed hands or was refreshed';
          break;
        }
        case 'expire-ticket': {
          const r = db.prepare('DELETE FROM queue WHERE id=? AND polled_at IS ?').run(a.id, a.polledAt ?? null);
          if (r.changes) event(db, null, 'ticket-expired', a); else a.skipped = 'waiter polled again';
          break;
        }
        case 'free-lease':
          tx(db, () => {
            const s = a.seen || {};
            const r = db.prepare(`UPDATE slots SET state='free', token=NULL, owner=NULL, owner_pid=NULL, owner_start=NULL, pid_strict=0, phase=NULL, heartbeat_at=NULL,
              profile_fp=CASE WHEN ? THEN NULL ELSE profile_fp END, verified_fp=CASE WHEN ? THEN NULL ELSE verified_fp END,
              last_used_at=?, updated_at=? WHERE udid=? AND token=? AND state='reserved' AND (? = 0 OR (heartbeat_at IS ? AND phase IS ? AND owner_pid IS ?))`)
              .run(a.unknownProfile ? 1 : 0, a.unknownProfile ? 1 : 0, Date.now(), Date.now(), a.udid, a.token, a.seen ? 1 : 0, s.heartbeatAt ?? null, s.phase ?? null, s.ownerPid ?? null);
            if (r.changes) { db.prepare('DELETE FROM locks WHERE token=?').run(a.token); db.prepare('DELETE FROM queue WHERE token=?').run(a.token); event(db, a.udid, 'lease-recovered', a); }
            else a.skipped = 'lease changed since planning (heartbeat, hand-over or release)';
          });
          break;
        case 'extend-lease':
          db.prepare(`UPDATE slots SET heartbeat_at=? WHERE udid=? AND token=? AND state='reserved'`).run(Date.now(), a.udid, a.token);
          event(db, a.udid, 'lease-extended', a); break;
        case 'quarantine':
          if (!slots.quarantine(db, a.udid, a.why, { onlyIfFree: true })) a.skipped = 'slot no longer free'; break;
        case 'clear-pending':
          db.prepare(`UPDATE slots SET pending_shutdown=0 WHERE udid=? AND state='free'`).run(a.udid); break;
        case 'note-boot':
          db.prepare('UPDATE slots SET booted_at=?, last_used_at=MAX(COALESCE(last_used_at,0), ?) WHERE udid=? AND booted_at IS NULL').run(Date.now(), Date.now(), a.udid); break;
        case 'shutdown': {
          // take the slot out of the pool first: a concurrent grant can never receive a simulator being shut down
          // (and only if it is still the idle slot that was planned: not used, re-leased or rebooted since)
          const token = `reconcile:${crypto.randomUUID()}`; const s = a.seen || {};
          // (a manual `slot shutdown` has no planning snapshot: it only requires the slot to be free right now)
          const took = db.prepare(`UPDATE slots SET state='reserved', token=?, owner='simpilot-reconcile', owner_pid=?, owner_start=?, pid_strict=1, phase='shutting-down', updated_at=?
            WHERE udid=? AND state='free' AND (? = 0 OR (last_used_at IS ? AND booted_at IS ?))`)
            .run(token, process.pid, host.selfStart(), Date.now(), a.udid, a.seen ? 1 : 0, s.lastUsedAt ?? null, s.bootedAt ?? null).changes === 1;
          if (!took) { a.skipped = 'slot used or changed since planning'; break; }
          let shut = false;
          try {
            if (host.hostRefs(a.udid).length) { a.skipped = 'became busy'; break; }
            slots.shutdownSlot(db, a.udid, a.why); shut = true;
            if (a.relief) tx(db, () => resources.hold(db, cfg, a.why));
          } finally {
            db.prepare(`UPDATE slots SET state='free', token=NULL, owner=NULL, owner_pid=NULL, owner_start=NULL, pid_strict=0, phase=NULL,
              pending_shutdown=CASE WHEN ? THEN 0 ELSE pending_shutdown END, updated_at=? WHERE udid=? AND token=?`).run(shut ? 1 : 0, Date.now(), a.udid, token);
          }
          break;
        }
        default: continue;    // 'skip' and other informational entries
      }
      if (a.kind !== 'skip') { done.push(a); log(`${a.kind}${a.name ? ` ${a.name}` : ''}: ${a.why}${a.skipped ? ` (skipped: ${a.skipped})` : ''}`); }
    } catch (e) { a.error = e.message; a.errorCode = e.code; done.push(a); log(`${a.kind} ${a.name || ''} failed: ${e.message}`); }
  }
  return done;
}

// longer than one shutdown step; refreshed before every action
const RECONCILE_LOCK_MS = (slots.STEP_SEC.shutdown + 180) * 1000;

/** Full reconcile pass, serialized machine-wide by the 'reconcile' lock. Throws (and changes nothing) if the host cannot be observed. */
function reconcile(db, cfg, { dryRun = false, log } = {}) {
  const token = crypto.randomUUID();
  if (!dryRun && !slots.acquireLock(db, 'reconcile', token, 'reconcile', RECONCILE_LOCK_MS)) return { skipped: 'another reconcile is running', actions: [] };
  try {
    const st = gather(db, cfg);
    const acts = planReconcile(st);
    if (dryRun) return { dryRun: true, actions: acts, pressure: st.pressure };
    return { actions: applyActions(db, cfg, acts, { log, onStep: () => slots.refreshLock(db, 'reconcile', token, RECONCILE_LOCK_MS) }), pressure: st.pressure };
  } finally { if (!dryRun) slots.releaseLock(db, 'reconcile', token); }
}

module.exports = { gather, planReconcile, applyActions, reconcile };
