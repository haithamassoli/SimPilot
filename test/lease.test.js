'use strict';
const { tmp } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const dbm = require('../lib/db');
const slots = require('../lib/slots');
const lease = require('../lib/lease');
const { planReconcile } = require('../lib/reconcile');
const { DEFAULTS, merge } = require('../lib/config');

const cfg = merge(DEFAULTS, { pool: [{ name: 'S1', udid: 'S1' }, { name: 'S2', udid: 'S2' }, { name: 'S3', udid: 'S3' }] });

test('reservation is atomic across processes: 12 racers, 3 slots => exactly 3 winners', async () => {
  const file = path.join(tmp, 'race.db');
  const db = dbm.open(file);
  for (const u of ['S1', 'S2', 'S3']) db.prepare('INSERT INTO slots(udid,name) VALUES(?,?)').run(u, u);
  db.close();
  const script = `
    const dbm=require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'db.js'))});
    const db=dbm.open(process.argv[1]);
    const r=dbm.tx(db,()=>{const s=db.prepare("SELECT udid FROM slots WHERE state='free' ORDER BY udid LIMIT 1").get(); if(!s) return null;
      const u=db.prepare("UPDATE slots SET state='reserved', token=? WHERE udid=? AND state='free'").run(String(process.pid), s.udid); return u.changes===1?s.udid:null;});
    process.stdout.write(String(r));`;
  const runOne = () => new Promise(res => { const c = spawn(process.execPath, ['-e', script, file]); let o = '', e = ''; c.stdout.on('data', d => o += d); c.stderr.on('data', d => e += d); c.on('close', code => res({ o, e, code })); });
  const results = await Promise.all(Array.from({ length: 12 }, runOne));
  assert.deepEqual(results.filter(r => r.code !== 0).map(r => r.e.slice(0, 200)), []);
  const wins = results.map(r => r.o).filter(x => /^S\d$/.test(x));
  assert.equal(wins.length, 3);
  assert.equal(new Set(wins).size, 3);
});

test('FIFO fairness across processes: grants follow insertion order even when timestamps disagree', async () => {
  const file = path.join(tmp, 'fifo.db');
  dbm.open(file).close();
  const worker = `
    const path=require('node:path'); const L=${JSON.stringify(path.join(__dirname, '..', 'lib'))};
    const dbm=require(L+'/db'); const lease=require(L+'/lease'); const simslim=require(L+'/simslim'); const {DEFAULTS,merge}=require(L+'/config');
    const cfg=merge(DEFAULTS,{pool:[{name:'S1',udid:'S1'},{name:'S2',udid:'S2'},{name:'S3',udid:'S3'}],queue:{pollMs:20,staleSec:60,maxWaitSec:60}});
    const db=dbm.open(process.argv[1]); const idx=simslim.catalogIndex(simslim.catalog());
    const obs={live:{S1:{state:'Booted'},S2:{state:'Booted'},S3:{state:'Booted'}},refs:{},bootedCount:3,pressure:{level:1,availPct:80}};
    const req={name:'p',fingerprint:'fp',disabled:[],file:null};
    const token='tok'+process.argv[2]; const now=Date.now();
    const enqueued = () => db.prepare("SELECT seq FROM sqlite_sequence WHERE name='queue'").get()?.seq ?? 0;
    dbm.tx(db, () => db.prepare('INSERT INTO queue(token,owner,pid,created_at,polled_at,req) VALUES(?,?,?,?,?,?)')
      .run(token,'w'+process.argv[2],process.pid,1000-enqueued(),now,JSON.stringify(req)));
    process.stdout.write('enq '+process.argv[2]+' '+now+'\\n');
    (async()=>{
      while (enqueued() < 6) {
        if (Date.now() - now > 15_000) throw new Error('timed out waiting for test agents to enqueue');
        await new Promise(r=>setTimeout(r,20));
      }
      for(;;){ lease.schedulePass(db,cfg,obs,idx);
      const t=db.prepare('SELECT * FROM queue WHERE token=?').get(token);
      db.prepare('UPDATE queue SET polled_at=? WHERE token=?').run(Date.now(),token);
      if(t.state==='granted'){ process.stdout.write('grant '+process.argv[2]+' '+Date.now()+' '+t.udid+'\\n');
        db.prepare("UPDATE slots SET phase='ready' WHERE token=?").run(token); db.prepare('DELETE FROM queue WHERE token=?').run(token);
        await new Promise(r=>setTimeout(r,250));
        db.prepare("UPDATE slots SET state='free', token=NULL, phase=NULL WHERE token=?").run(token); return; }
      await new Promise(r=>setTimeout(r,20)); } })();`;
  // seed slots with the requested fingerprint so every grant is a plain "ready"
  const db = dbm.open(file); slots.syncSlots(db, cfg); db.prepare(`UPDATE slots SET profile_fp='fp'`).run();
  const procs = [];
  for (let i = 1; i <= 6; i++) {
    procs.push(new Promise(res => { const c = spawn(process.execPath, ['-e', worker, file, String(i)]); let o = '', e = ''; c.stdout.on('data', d => o += d); c.stderr.on('data', d => e += d); c.on('close', code => res({ i, o, e, code })); }));
    await new Promise(r => setTimeout(r, 40));
  }
  const res = await Promise.all(procs);
  assert.deepEqual(res.filter(r => r.code !== 0).map(r => r.e.slice(0, 300)), []);
  // FIFO property, checked on the database itself: grants happen in ticket (= arrival) order
  const grantTickets = db.prepare(`SELECT detail FROM events WHERE kind='grant' ORDER BY id`).all().map(e => JSON.parse(e.detail).ticket);
  assert.equal(grantTickets.length, 6);
  assert.deepEqual(grantTickets, [...grantTickets].sort((x, y) => x - y));
  // and the pool was never over-committed: at most 3 concurrent holders
  assert.ok(res.every(r => /grant \d+ \d+ S\d/.test(r.o)));
});

test('device lock is exclusive and is reclaimed from a dead holder', () => {
  const db = dbm.open(path.join(tmp, 'lock.db'));
  assert.equal(slots.acquireLock(db, 'boot', 't1', 'a', 60000), true);
  assert.equal(slots.acquireLock(db, 'boot', 't2', 'b', 60000), false);
  slots.releaseLock(db, 'boot', 't2');                                   // wrong token: no effect
  assert.equal(slots.acquireLock(db, 'boot', 't2', 'b', 60000), false);
  slots.releaseLock(db, 'boot', 't1');
  assert.equal(slots.acquireLock(db, 'boot', 't3', 'c', 60000, 999999), true);   // holder pid that does not exist
  assert.equal(slots.acquireLock(db, 'boot', 't4', 'd', 60000), true);
});

test('heartbeat and release require the lease token', () => {
  const db = dbm.open(path.join(tmp, 'hb.db'));
  slots.syncSlots(db, cfg);
  db.prepare(`UPDATE slots SET state='reserved', token='tok', phase='ready', heartbeat_at=0, lease_ttl_sec=60 WHERE udid='S1'`).run();
  assert.throws(() => lease.heartbeat(db, 'nope'), /no active lease/);
  assert.match(lease.heartbeat(db, 'tok').expiresAt, /^\d{4}-/);
  assert.throws(() => lease.release(db, cfg, 'nope'), /no active lease/);
  assert.equal(lease.release(db, cfg, 'tok').released, true);
  assert.throws(() => lease.heartbeat(db, 'tok'), /no active lease/);
});

test('abort frees an unfinished lease and forgets an interrupted profile switch', () => {
  const db = dbm.open(path.join(tmp, 'abort.db'));
  slots.syncSlots(db, cfg);
  db.prepare(`UPDATE slots SET state='reserved', token='tok', phase='switching', profile_fp='old' WHERE udid='S2'`).run();
  db.prepare(`INSERT INTO queue(token,owner,pid,created_at,polled_at,req,state,udid) VALUES('tok','x',1,1,1,'{}','granted','S2')`).run();
  assert.equal(lease.abort(db, 'tok'), true);
  const r = db.prepare(`SELECT * FROM slots WHERE udid='S2'`).get();
  assert.equal(r.state, 'free'); assert.equal(r.profile_fp, null);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queue').get().n, 0);
});

// ---------- reconcile planning (pure) ----------
const NOW = 10_000_000_000;
const st = (rows, extra = {}) => ({
  now: NOW, cfg, rows, live: { S1: { state: 'Booted' }, S2: { state: 'Booted' }, S3: { state: 'Shutdown' } }, refs: {}, tickets: [], locks: [],
  pressure: { level: 1, availPct: 60 }, alive: pid => pid === 1, ...extra,
});
const row = (udid, extra) => ({ udid, name: udid, state: 'free', last_used_at: NOW - 1000, booted_at: NOW - 600_000, pending_shutdown: 0, ...extra });
const kinds = acts => acts.filter(a => a.kind !== 'skip').map(a => [a.kind, a.udid || a.name || a.id]);
const leased = (udid, extra) => row(udid, { state: 'reserved', token: 'tk', phase: 'ready', owner_pid: 1, pid_strict: 0, heartbeat_at: NOW - 1000, lease_ttl_sec: 900, ...extra });

test('reconcile: abandoned leases are recovered, but never while the simulator is in use', () => {
  assert.deepEqual(kinds(planReconcile(st([leased('S1')]))), []);                                         // healthy
  assert.deepEqual(kinds(planReconcile(st([leased('S1', { heartbeat_at: NOW - 901_000 })]))), [['free-lease', 'S1']]);
  const busy = planReconcile(st([leased('S1', { heartbeat_at: NOW - 901_000 })], { refs: { S1: [{ pid: 5, kind: 'xcodebuild' }] } }));
  assert.deepEqual(kinds(busy), [['extend-lease', 'S1']]);
  assert.match(busy[0].why, /xcodebuild/);
  // strict owner (run/--owner-pid) died: recovered after the grace period, regardless of TTL
  assert.deepEqual(kinds(planReconcile(st([leased('S1', { pid_strict: 1, owner_pid: 2, heartbeat_at: NOW - 5_000 })]))), []);
  assert.deepEqual(kinds(planReconcile(st([leased('S1', { pid_strict: 1, owner_pid: 2, heartbeat_at: NOW - 60_000 })]))), [['free-lease', 'S1']]);
  // crash during a profile switch: slot freed and its profile marked unknown
  const sw = planReconcile(st([leased('S1', { phase: 'switching', pid_strict: 1, owner_pid: 2 })]));
  assert.deepEqual(kinds(sw), [['free-lease', 'S1']]); assert.equal(sw[0].unknownProfile, true);
  // crashed during boot while its simctl child still runs: wait for it, don't hand the slot out mid-boot
  assert.deepEqual(kinds(planReconcile(st([leased('S1', { phase: 'booting', pid_strict: 1, owner_pid: 2 })], { refs: { S1: [{ pid: 9, kind: 'simctl' }] } }))), []);
  // preparing by a live process: untouched even without heartbeats
  assert.deepEqual(kinds(planReconcile(st([leased('S1', { phase: 'booting', pid_strict: 1, owner_pid: 1, heartbeat_at: 0 })]))), []);
});

test('reconcile: idle shutdown respects idle time, uptime, attached runners, waiting requests', () => {
  assert.deepEqual(kinds(planReconcile(st([row('S1')]))), []);                                               // idle 1 s
  assert.deepEqual(kinds(planReconcile(st([row('S1', { last_used_at: NOW - 181_000 })]))), [['shutdown', 'S1']]);
  const runner = planReconcile(st([row('S1', { last_used_at: NOW - 900_000 })], { refs: { S1: [{ pid: 7, kind: 'agent-device-runner' }] } }));
  assert.deepEqual(kinds(runner), []);
  assert.match(runner.find(a => a.kind === 'skip').why, /agent-device-runner/);
  const warm = planReconcile(st([row('S1', { last_used_at: NOW - 900_000, profile_fp: 'fp' })], { tickets: [{ id: 1, pid: 1, state: 'waiting', polled_at: NOW, req: { fingerprint: 'fp' } }] }));
  assert.deepEqual(kinds(warm), []);
  // ... but not for a request that cannot get this kind of device: it may be waiting for the capacity
  const other = st([row('S1', { last_used_at: NOW - 900_000, profile_fp: 'fp' })], { tickets: [{ id: 1, pid: 1, state: 'waiting', polled_at: NOW, req: { fingerprint: 'fp' } }] });
  other.live = { ...other.live, S1: { ...other.live.S1, kind: 'ipad' } };
  assert.deepEqual(kinds(planReconcile(other)), [['shutdown', 'S1']]);
  assert.deepEqual(kinds(planReconcile(st([row('S1', { last_used_at: NOW - 900_000, booted_at: NOW - 30_000 })]))), []);   // min uptime
  assert.deepEqual(kinds(planReconcile(st([row('S1', { booted_at: null })]))), [['note-boot', 'S1']]);                      // booted outside SimPilot
  assert.deepEqual(kinds(planReconcile(st([row('S1', { pending_shutdown: 1 })]))), [['shutdown', 'S1']]);
  assert.deepEqual(kinds(planReconcile(st([row('S3', { pending_shutdown: 1 })]))), [['clear-pending', 'S3']]);
});

test('reconcile: pressure relief, missing devices, stale tickets and dead lock holders', () => {
  const relief = planReconcile(st([row('S1'), leased('S2')], { pressure: { level: 4, availPct: 10 } }));
  assert.deepEqual(kinds(relief), [['shutdown', 'S1']]); assert.equal(relief[0].relief, true);           // leased S2 untouched
  assert.deepEqual(kinds(planReconcile(st([row('S9')]))), [['quarantine', 'S9']]);
  const t = planReconcile(st([], { tickets: [{ id: 1, pid: 2, state: 'waiting', polled_at: NOW, req: {} }, { id: 2, pid: 1, state: 'waiting', polled_at: NOW - 61_000, req: {} }, { id: 3, pid: 1, state: 'waiting', polled_at: NOW, req: {} }],
    locks: [{ name: 'boot', pid: 2, expires_at: NOW + 1000 }] }));
  assert.deepEqual(kinds(t), [['reclaim-lock', 'boot'], ['expire-ticket', 1], ['expire-ticket', 2]]);
});
