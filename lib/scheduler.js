'use strict';
/**
 * Slot selection and FIFO grant planning. Pure functions: callers pass in observed state.
 *
 * Options for one request on one free slot (lower is better):
 *   0    ready                 booted, exact profile
 *   0.5  ready-superset        booted, profile enables a superset of the requested services (only if allowed)
 *   1    boot                  shut down, exact profile                      [new boot]
 *   2    switch-boot           shut down, other profile: switch then boot     [new boot]
 *   3    shutdown-switch-boot  booted idle slot with another profile          [replaces a booted simulator]
 * "New boot" options need the resource gate open, free capacity, no other boot in flight and no reboot cooldown.
 */
const fs = require('node:fs');
const { readJSON } = require('./util');
const simslim = require('./simslim');
const { thresholdCheck, criticalCheck } = require('./resources');

const PLANS = { 0: 'ready', 0.5: 'ready-superset', 1: 'boot', 2: 'switch-boot', 3: 'shutdown-switch-boot' };
const IN_FLIGHT = new Set(['pending-boot', 'switching', 'booting']);

const disabledCache = new Map();
function profileDisabled(file, idx) {
  if (!file) return null;
  try {
    const m = fs.statSync(file).mtimeMs; const c = disabledCache.get(file);
    if (c && c.m === m) return c.set;
    const set = new Set(simslim.effectiveDisabled(readJSON(file), idx));
    disabledCache.set(file, { m, set }); return set;
  } catch { return null; }
}

/** Options for one slot, or null when the slot is unusable for anyone right now. */
function slotOption(row, live, req, idx, refs, allowSuperset) {
  if (row.state !== 'free' || !live || (refs && refs.length)) return null;
  const booted = live.state === 'Booted';
  if (!booted && live.state !== 'Shutdown') return null;      // Booting / ShuttingDown / Creating: transient
  const exact = !!row.profile_fp && row.profile_fp === req.fingerprint;
  let score;
  if (booted && exact) score = 0;
  else if (booted && allowSuperset) {
    const have = profileDisabled(row.profile_file, idx); const want = new Set(req.disabled);
    score = have && [...have].every(l => want.has(l)) ? 0.5 : 3;
  } else if (!booted && exact) score = 1;
  else score = booted ? 3 : 2;
  return { udid: row.udid, row, booted, exact, score, plan: PLANS[score], newBoot: score === 1 || score === 2, boots: score >= 1 };
}

/** Rank free slots for a request (used by `slot prepare` and status explanations). */
function rankSlots(rows, liveByUdid, req, idx, refsByUdid = {}, { allowSuperset = false } = {}) {
  return rows.map(r => slotOption(r, liveByUdid[r.udid], req, idx, refsByUdid[r.udid], allowSuperset)).filter(Boolean)
    .sort((a, b) => a.score - b.score || (a.row.last_used_at || 0) - (b.row.last_used_at || 0));
}

/** Slots a request may use: the pinned one, or those of its device kind. A default request never gets an iPad. */
function eligible(slots, live, req) {
  if (req.pinUdid) return slots.filter(s => s.udid === req.pinUdid);
  const kind = req.deviceKind || 'iphone';
  // a slot simctl does not list has no kind: kept, so that the queue message can say it is missing
  return slots.filter(s => !live[s.udid] || (live[s.udid].kind || 'iphone') === kind);
}

/** Why no slot is usable at all (for queue messages). */
function unavailable(slots, live, refs, claimed) {
  const why = slots.map(s => {
    if (claimed.has(s.udid) || s.state === 'reserved') return `${s.name} leased`;
    if (s.state === 'quarantined') return `${s.name} quarantined`;
    if (!live[s.udid]) return `${s.name} missing`;
    if (refs[s.udid]?.length) return `${s.name} in use by ${[...new Set(refs[s.udid].map(r => r.kind))].join(', ')}`;
    return `${s.name} ${live[s.udid].state.toLowerCase()}`;
  });
  return why.length ? `no usable slot: ${why.join('; ')}` : 'no pool slots';
}

/**
 * Plan grants for waiting tickets in FIFO order (greedy: each ticket gets its best still-unclaimed option).
 * ctx: { slots, live, refs, idx, cfg, bootedCount, gate:{open,reason}, pressure, now }
 * Returns { grants: [{ticket, option}], blocked: {ticketId: reason} }.
 */
function planGrants(tickets, ctx) {
  const { slots, live, refs, idx, cfg, gate, now } = ctx;
  const claimed = new Set();
  let booted = ctx.bootedCount;
  let inFlight = slots.some(s => s.state === 'reserved' && IN_FLIGHT.has(s.phase));
  const grants = []; const blocked = {};
  // critical memory: hand out nothing, not even a warm simulator (its workload still needs memory)
  const critical = ctx.pressure && criticalCheck(cfg, ctx.pressure);
  if (critical) { for (const t of tickets) blocked[t.id] = `paused: ${critical}`; return { grants, blocked }; }
  tickets.forEach((t, i) => {
    const later = new Set(tickets.slice(i + 1).map(x => x.req.fingerprint));
    const allowSuperset = t.req.allowSuperset ?? cfg.profiles.allowSuperset;
    const mine = eligible(slots, live, t.req);
    const opts = mine.filter(s => !claimed.has(s.udid)).map(s => slotOption(s, live[s.udid], t.req, idx, refs[s.udid], allowSuperset)).filter(Boolean);
    const reasons = [];
    const allowed = opts.filter(o => {
      if (o.boots && inFlight) { reasons.push('another simulator is booting'); return false; }
      if (o.score === 3 && ctx.pressure) {   // (unknown pressure pauses replacements too: thresholdCheck fails closed)
        // replacing a booted simulator frees its memory first, but the new profile may need more: same thresholds,
        // evaluated as if the replaced simulator were already gone (so a lone replacement uses the first-simulator rule)
        const why = thresholdCheck(cfg, booted - 1, ctx.pressure);
        if (why) { reasons.push(`replacing a booted simulator paused: ${why}`); return false; }
      }
      if (!o.newBoot) return true;
      if (!gate.open) { reasons.push(gate.reason); return false; }
      if (booted >= cfg.maxConcurrentSimulators) { reasons.push(`capacity ${booted}/${cfg.maxConcurrentSimulators} booted`); return false; }
      const since = now - (o.row.shutdown_at || 0);
      if (since < cfg.cooldown.rebootSec * 1000) { reasons.push(`${o.row.name} cooling down after shutdown`); return false; }
      return true;
    });
    // tiebreak: don't take a warm slot that a later waiter wants exactly; then least recently used
    allowed.sort((a, b) => a.score - b.score
      || (a.score === 3 ? (later.has(a.row.profile_fp) ? 1 : 0) - (later.has(b.row.profile_fp) ? 1 : 0) : 0)
      || (a.row.last_used_at || 0) - (b.row.last_used_at || 0));
    const pick = allowed[0];
    if (!pick) { blocked[t.id] = opts.length ? [...new Set(reasons)].join('; ') : unavailable(mine, live, refs, claimed); return; }
    claimed.add(pick.udid);
    if (pick.newBoot) booted++;
    if (pick.boots) inFlight = true;
    grants.push({ ticket: t, option: pick });
  });
  return { grants, blocked };
}

module.exports = { rankSlots, slotOption, eligible, planGrants, profileDisabled, IN_FLIGHT };
