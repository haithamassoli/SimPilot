'use strict';
const { tmp } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const simslim = require('../lib/simslim');
const sched = require('../lib/scheduler');
const resources = require('../lib/resources');
const dbm = require('../lib/db');
const { DEFAULTS, merge, migrate } = require('../lib/config');
const { writeJSONAtomic } = require('../lib/util');
const { fingerprint } = require('../lib/profiles');

const idx = simslim.catalogIndex(simslim.catalog());
function prof(name, body) {
  const f = path.join(tmp, 'p', `${name}.json`); writeJSONAtomic(f, { name, ...body });
  const disabled = simslim.effectiveDisabled(body, idx);
  return { file: f, name, disabled, fingerprint: fingerprint(disabled) };
}
const MIN = prof('min', { except: [], keep: [] });
const PUSH = prof('push', { except: [], keep: ['com.apple.apsd'] });
const CONS = prof('cons', { except: ['store', 'web', 'photos', 'search', 'pim', 'widgets', 'siri', 'other'], keep: [] });

const cfg = merge(DEFAULTS, {});
const slot = (udid, p, extra = {}) => ({ udid, name: udid, state: 'free', profile_fp: p?.fingerprint ?? null, profile_file: p?.file ?? null, last_used_at: 0, shutdown_at: 0, ...extra });
const ticket = (id, req, extra = {}) => ({ id, token: `t${id}`, req, created_at: id, ...extra });
const OPEN = { open: true };
const plan = (tickets, slots, live, extra = {}) => sched.planGrants(tickets, { slots, live, refs: {}, idx, cfg, bootedCount: Object.values(live).filter(l => l.state === 'Booted').length, gate: OPEN, now: 1e12, ...extra });
const grants = p => p.grants.map(g => [g.ticket.id, g.option.udid, g.option.plan]);

test('slot options: exact first; superset only when allowed; busy/transient/missing slots unusable', () => {
  const live = { A: { state: 'Booted' }, B: { state: 'Shutdown' }, C: { state: 'Booted' }, D: { state: 'Shutdown' } };
  const rows = [slot('A', CONS), slot('B', PUSH), slot('C', PUSH), slot('D', null)];
  assert.deepEqual(sched.rankSlots(rows, live, PUSH, idx).map(o => [o.udid, o.plan]), [['C', 'ready'], ['B', 'boot'], ['D', 'switch-boot'], ['A', 'shutdown-switch-boot']]);
  assert.equal(sched.rankSlots(rows, live, PUSH, idx, {}, { allowSuperset: true }).find(o => o.udid === 'A').plan, 'ready-superset');
  // MIN disables everything: a booted MIN slot is never a superset for PUSH (it lacks apsd)
  assert.equal(sched.rankSlots([slot('X', MIN)], { X: { state: 'Booted' } }, PUSH, idx, {}, { allowSuperset: true })[0].plan, 'shutdown-switch-boot');
  assert.deepEqual(sched.rankSlots([slot('R', MIN, { state: 'reserved' }), slot('Q', MIN, { state: 'quarantined' }), slot('M', MIN), slot('H', MIN), slot('T', MIN)],
    { R: { state: 'Booted' }, Q: { state: 'Booted' }, H: { state: 'Booted' }, T: { state: 'Booting' } }, MIN, idx, { H: [{ pid: 1, kind: 'xcodebuild' }] }), []);
});

test('three agents, same minimal profile: warm exact slot first, then one boot at a time', () => {
  const live = { A: { state: 'Booted' }, B: { state: 'Shutdown' }, C: { state: 'Shutdown' } };
  const slots = [slot('A', MIN), slot('B', MIN), slot('C', PUSH)];
  const ts = [ticket(1, MIN), ticket(2, MIN), ticket(3, MIN)];
  let p = plan(ts, slots, live);
  assert.deepEqual(grants(p), [[1, 'A', 'ready'], [2, 'B', 'boot']]);
  assert.match(p.blocked[3], /another simulator is booting/);
  // B finished booting; same profile can be served by several slots at once
  p = plan([ts[2]], [slot('A', MIN, { state: 'reserved', phase: 'ready' }), slot('B', MIN, { state: 'reserved', phase: 'ready' }), slots[2]], { ...live, B: { state: 'Booted' } });
  assert.deepEqual(grants(p), [[3, 'C', 'switch-boot']]);
});

test('three agents, different profiles: each prefers its own warm profile; FIFO tiebreak keeps warm slots for later waiters', () => {
  const live = { A: { state: 'Booted' }, B: { state: 'Booted' }, C: { state: 'Booted' } };
  const slots = [slot('A', MIN), slot('B', PUSH), slot('C', CONS)];
  assert.deepEqual(grants(plan([ticket(1, CONS), ticket(2, MIN), ticket(3, PUSH)], slots, live)), [[1, 'C', 'ready'], [2, 'A', 'ready'], [3, 'B', 'ready']]);
  // head needs a new profile, capacity full: it takes the warm slot nobody behind it wants
  const NEW = prof('new', { except: ['web'], keep: [] });
  assert.deepEqual(grants(plan([ticket(1, NEW), ticket(2, MIN)], slots, live)), [[1, 'B', 'shutdown-switch-boot'], [2, 'A', 'ready']]);
});

test('new boots need gate, capacity and cooldown; non-boot options are unaffected', () => {
  const live = { A: { state: 'Booted' }, B: { state: 'Shutdown' } };
  const slots = [slot('A', PUSH), slot('B', MIN)];
  let p = plan([ticket(1, MIN)], slots, live, { gate: { open: false, reason: 'memory pressure level 2' } });
  assert.deepEqual(grants(p), [[1, 'A', 'shutdown-switch-boot']]);      // replace, don't add
  // under pressure a replacement is paused too, unless it is the only simulator (first-simulator rule)
  p = plan([ticket(1, MIN)], [slot('A', PUSH), slot('C', CONS)], { A: { state: 'Booted' }, C: { state: 'Booted' } }, { pressure: { level: 2, availPct: 40 } });
  assert.match(p.blocked[1], /replacing a booted simulator paused: memory pressure level 2/);
  p = plan([ticket(1, MIN)], [slot('A', PUSH)], { A: { state: 'Booted' } }, { pressure: { level: 2, availPct: 40 } });
  assert.deepEqual(grants(p), [[1, 'A', 'shutdown-switch-boot']]);
  p = plan([ticket(1, MIN)], [slot('B', MIN)], { B: { state: 'Shutdown' } }, { gate: { open: false, reason: 'memory pressure level 2' } });
  assert.match(p.blocked[1], /pressure/);
  p = plan([ticket(1, MIN)], [slot('B', MIN)], { B: { state: 'Shutdown' } }, { bootedCount: 3 });
  assert.match(p.blocked[1], /capacity 3\/3/);
  p = plan([ticket(1, MIN)], [slot('B', MIN, { shutdown_at: 1e12 - 5000 })], { B: { state: 'Shutdown' } });
  assert.match(p.blocked[1], /cooling down/);
  p = plan([ticket(1, { ...MIN, pinUdid: 'B' })], slots, live);
  assert.deepEqual(grants(p), [[1, 'B', 'boot']]);
});

test('device kind: an iPad is only handed out on request, whatever its profile match', () => {
  const live = { P: { state: 'Booted', kind: 'ipad' }, A: { state: 'Shutdown', kind: 'iphone' } };
  const slots = [slot('P', MIN), slot('A', PUSH)];
  assert.deepEqual(grants(plan([ticket(1, MIN)], slots, live)), [[1, 'A', 'switch-boot']]);          // not the warm exact iPad
  assert.deepEqual(grants(plan([ticket(1, { ...PUSH, deviceKind: 'ipad' })], slots, live)), [[1, 'P', 'shutdown-switch-boot']]);
  assert.deepEqual(grants(plan([ticket(1, { ...MIN, pinUdid: 'P' })], slots, live)), [[1, 'P', 'ready']]);
  // the leased iPad does not hold up iPhone requests behind the one that waits for it
  const p = plan([ticket(1, { ...MIN, deviceKind: 'ipad' }), ticket(2, MIN)], [slot('P', MIN, { state: 'reserved', phase: 'ready' }), slots[1]], live);
  assert.deepEqual(grants(p), [[2, 'A', 'switch-boot']]);
  assert.equal(p.blocked[1], 'no usable slot: P leased');
});

test('resource thresholds: first-simulator rule is configurable', () => {
  assert.equal(resources.thresholdCheck(cfg, 0, { level: 2, availPct: 30 }), null);
  assert.match(resources.thresholdCheck(cfg, 0, { level: 4, availPct: 60 }), /level 4/);
  assert.match(resources.thresholdCheck(cfg, 1, { level: 2, availPct: 60 }), /level 2 \(max 1\)/);
  assert.match(resources.thresholdCheck(cfg, 2, { level: 1, availPct: 40 }), /40% < 45%/);
  const off = merge(cfg, { resources: { firstSimulator: { enabled: false } } });
  assert.match(resources.thresholdCheck(off, 0, { level: 2, availPct: 60 }), /level 2 \(max 1\)/);
  assert.match(resources.postBootCheck(cfg, { level: 4, availPct: 50 }), /post-boot/);
  assert.equal(resources.reliefNeeded(cfg, { level: 2, availPct: 30 }), null);
  assert.match(resources.reliefNeeded(cfg, { level: 2, availPct: 10 }), /10%/);
});

test('boot gate hysteresis: closes immediately, reopens only after resources stayed OK; hold pauses boots', () => {
  const db = dbm.open(path.join(tmp, 'gate.db'));
  const good = { level: 1, availPct: 60 }, bad = { level: 2, availPct: 60 };
  let t = 1_000_000;
  assert.equal(resources.bootGate(db, cfg, 1, good, t).open, true);
  assert.equal(resources.bootGate(db, cfg, 1, bad, t += 1000).open, false);
  assert.match(resources.bootGate(db, cfg, 1, good, t += 1000).reason, /recovering/);
  assert.equal(resources.bootGate(db, cfg, 1, good, t += 10_000).open, false);
  assert.equal(resources.bootGate(db, cfg, 1, bad, t += 1000).open, false);           // flap resets the timer
  assert.equal(resources.bootGate(db, cfg, 1, good, t += 1000).open, false);
  assert.equal(resources.bootGate(db, cfg, 1, good, t += cfg.resources.reopenAfterSec * 1000).open, true);
  resources.hold(db, cfg, 'post-boot memory', t);
  assert.match(resources.bootGate(db, cfg, 1, good, t + 1000).reason, /hold/);
  assert.equal(resources.bootGate(db, cfg, 1, good, t + cfg.resources.holdAfterFailSec * 1000 + 1).open, false);   // hold over -> recovering
  assert.equal(resources.bootGate(db, cfg, 1, good, t + (cfg.resources.holdAfterFailSec + cfg.resources.reopenAfterSec) * 1000 + 2).open, true);
});

test('config: 0.1 flat keys migrate to the nested shape', () => {
  const m = migrate({ idleShutdownMinutes: 5, resourceGate: { maxPressureLevel: 1, minAvailPct: 40, firstMaxPressureLevel: 2, firstMinAvailPct: 20 }, pool: [] });
  const c = merge(DEFAULTS, m);
  assert.equal(c.idle.shutdownAfterSec, 300);
  assert.deepEqual(c.resources.normal, { maxPressureLevel: 1, minAvailPct: 40 });
  assert.deepEqual(c.resources.firstSimulator, { enabled: true, maxPressureLevel: 2, minAvailPct: 20 });
  assert.equal(c.resources.reopenAfterSec, DEFAULTS.resources.reopenAfterSec);
});

module.exports = { MIN, PUSH, CONS, prof, slot };
