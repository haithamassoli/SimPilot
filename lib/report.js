'use strict';
/** `simpilot status` and `simpilot doctor`. Read-only. */
const fs = require('node:fs');
const path = require('node:path');
const { run, STATE_DIR } = require('./util');
const { getMeta } = require('./db');
const host = require('./host');
const simslim = require('./simslim');
const lease = require('./lease');
const reconcile = require('./reconcile');
const daemon = require('./daemon');
const agents = require('./agents');
const validation = require('./validation');
const { configFile } = require('./config');

const MIN_NODE = [22, 13];   // node:sqlite without --experimental-sqlite (see README "Compatibility")

function status(db, cfg) {
  let obs, observeError;
  try { obs = lease.observe(cfg); } catch (e) {
    if (e.code !== 'observe') throw e;
    observeError = e.message; obs = { devs: [], procs: null, live: {}, refs: {}, bootedCount: null, pressure: host.pressure() };
  }
  const now = Date.now();
  const rows = lease.poolRows(db, cfg);
  const pool = new Set(cfg.pool.map(s => s.udid));
  const slots = rows.map(r => {
    const refs = obs.refs[r.udid] || [];
    const l = r.state === 'reserved' && r.owner !== 'simpilot-reconcile' ? {
      owner: r.owner, phase: r.phase, project: r.project_id, task: r.task,
      ownerPid: r.owner_pid, ownerAlive: host.isAlive(r.owner_pid, r.owner_start, obs.procs), strict: !!r.pid_strict,
      expiresInSec: r.heartbeat_at ? Math.round((r.heartbeat_at + (r.lease_ttl_sec || cfg.lease.ttlSec) * 1000 - now) / 1000) : null,
    } : null;
    return {
      name: r.name, udid: r.udid, kind: obs.live[r.udid]?.kind, state: r.state, device: obs.live[r.udid]?.state || (observeError ? 'unknown' : 'missing'),
      profile: r.profile_name, fingerprint: r.profile_fp, verified: !!r.verified_fp && r.verified_fp === r.profile_fp,
      validation: r.project_id && r.profile_fp ? validation.profileStatus(db, r.project_id, r.task, r.profile_fp).status : undefined,
      lease: l, hostRefs: refs.map(x => x.kind), pendingShutdown: !!r.pending_shutdown,
      idleSec: r.state === 'free' && obs.live[r.udid]?.state === 'Booted' ? Math.round((now - Math.max(r.last_used_at || 0, r.booted_at || 0)) / 1000) : null,
      note: r.note || undefined,
    };
  });
  const queue = db.prepare('SELECT * FROM queue ORDER BY id').all().map((t, i) => {
    const req = JSON.parse(t.req);
    return { position: i + 1, owner: t.owner, pid: t.pid, state: t.state, profile: req.name, waitedSec: Math.round((now - t.created_at) / 1000), reason: t.reason, udid: t.udid };
  });
  return {
    observeError,
    capacity: { max: cfg.maxConcurrentSimulators, booted: obs.bootedCount, pool: cfg.pool.length },
    pressure: obs.pressure, gate: getMeta(db, 'gate', { open: true }),
    bootLock: db.prepare(`SELECT owner, pid, expires_at FROM locks WHERE name='boot'`).get() || null,
    slots, queue,
    external: obs.devs.filter(d => host.RUNNING.has(d.state) && !pool.has(d.udid)).map(d => ({ name: d.name, udid: d.udid, set: d.set })),
    daemon: daemon.status(),
  };
}

function doctor(db, cfg) {
  const checks = [];
  const add = (id, st, detail) => checks.push({ id, status: st, detail });
  const [maj, min] = process.versions.node.split('.').map(Number);
  add('node', maj > 22 || (maj === 22 && min >= MIN_NODE[1]) ? 'ok' : 'fail', `node ${process.versions.node} (needs >= ${MIN_NODE.join('.')})`);
  try {
    const v = simslim.version();
    add('simslim', simslim.SUPPORTED.test(v) ? 'ok' : 'warn', `simslim ${v}${simslim.SUPPORTED.test(v) ? '' : ' (untested version: run `simpilot compat`)'}`);
  } catch (e) { add('simslim', 'fail', `simslim not usable: ${e.message} (brew install mobai-app/tap/simslim)`); }
  const rts = run('xcrun', ['simctl', 'list', 'runtimes', '-j']);
  let runtimes = [];
  try { runtimes = JSON.parse(rts.stdout).runtimes; } catch {}
  const rt = runtimes.find(r => r.identifier === cfg.runtime);
  add('runtime', rt?.isAvailable ? 'ok' : 'fail', rt ? `${rt.name} (${rt.buildversion})${rt.isAvailable ? '' : ' unavailable'}` : `${cfg.runtime} not installed`);
  add('config', cfg.pool.length ? 'ok' : 'fail', `${configFile()}: ${cfg.pool.length} pool slots, max ${cfg.maxConcurrentSimulators} booted`);
  let devs = [];
  try { devs = host.devices(); add('simctl', 'ok', `${devs.length} devices listed (default, testing, previews sets)`); }
  catch (e) { add('simctl', 'fail', `${e.message} — SimPilot grants nothing and the reconciler changes nothing until this works`); }
  const byUdid = Object.fromEntries(devs.map(d => [d.udid, d]));
  for (const s of cfg.pool) {
    const d = byUdid[s.udid];
    add(`slot:${s.name}`, !d ? 'fail' : d.runtime !== cfg.runtime ? 'warn' : 'ok', d ? `${d.kind}, ${d.state}, ${d.runtime.split('.').pop()}, set ${d.set}` : `${s.udid} not found`);
  }
  for (const r of db.prepare(`SELECT name, note FROM slots WHERE state='quarantined'`).all()) add(`quarantine:${r.name}`, 'warn', `${r.note} — inspect, then \`simpilot slot unquarantine --udid …\``);
  const ic = db.prepare('PRAGMA integrity_check').get();
  add('database', Object.values(ic)[0] === 'ok' ? 'ok' : 'fail', `${path.join(STATE_DIR, 'state.db')} integrity ${Object.values(ic)[0]}, schema ${getMeta(db, 'schema_version')}`);
  const d = daemon.status();
  add('launchd', d.loaded ? (d.lastExit && !/^0|never/.test(d.lastExit) ? 'warn' : 'ok') : 'warn', d.loaded ? `${daemon.LABEL} ${d.state}, runs ${d.runs}, last exit ${d.lastExit}` : 'reconcile agent not loaded: `simpilot daemon install`');
  try {
    const pending = reconcile.planReconcile(reconcile.gather(db, cfg)).filter(a => ['free-lease', 'expire-ticket', 'reclaim-lock', 'quarantine'].includes(a.kind));
    add('stale-state', pending.length ? 'warn' : 'ok', pending.length ? pending.map(a => `${a.kind}${a.name ? ' ' + a.name : ''}: ${a.why}`).join('; ') + ' — `simpilot cleanup`' : 'no abandoned leases, stale tickets or locks');
  } catch (e) { if (e.code !== 'observe') throw e; add('stale-state', 'fail', `cannot observe the host: ${e.message}`); }
  const ext = devs.filter(x => host.RUNNING.has(x.state) && !cfg.pool.some(p => p.udid === x.udid));
  add('external', 'ok', ext.length ? `${ext.length} non-pool simulator(s) booted (count toward capacity, never touched): ${ext.map(x => x.name).join(', ')}` : 'no non-pool simulators booted');
  const pr = host.pressure();
  add('memory', pr.unknown ? 'fail' : pr.level >= 4 ? 'warn' : 'ok', pr.unknown ? `${pr.unknown}: new boots stay paused` : `pressure level ${pr.level}, ${pr.availPct}% available, swap ${pr.swapUsedMB} MB`);
  for (const a of agents.status()) add(`agents:${path.basename(path.dirname(a.file))}`, a.installed ? (a.upToDate ? 'ok' : 'warn') : 'warn', a.installed ? (a.upToDate ? `${a.file} up to date` : `${a.file} outdated: \`simpilot agents install\``) : `${a.file}: not installed`);
  const ok = !checks.some(c => c.status === 'fail');
  return { ok, checks };
}

module.exports = { status, doctor };
