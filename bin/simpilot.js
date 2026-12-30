#!/usr/bin/env node
'use strict';
// Node 22 flags node:sqlite as experimental on every run; keep that one notice out of agents' output
const emitWarning = process.emitWarning;
process.emitWarning = (w, ...rest) => (/SQLite is an experimental feature/.test(String(w?.message ?? w)) ? undefined : emitWarning.call(process, w, ...rest));
const fs = require('node:fs');
const path = require('node:path');
const dbm = require('../lib/db');
const host = require('../lib/host');
const simslim = require('../lib/simslim');
const profiles = require('../lib/profiles');
const slots = require('../lib/slots');
const lease = require('../lib/lease');
const reconcileLib = require('../lib/reconcile');
const report = require('../lib/report');
const validation = require('../lib/validation');
const daemon = require('../lib/daemon');
const agents = require('../lib/agents');
const { runCommand } = require('../lib/run');
const { loadConfig } = require('../lib/config');
const { FEATURES } = require('../lib/features');
const { analyze } = require('../lib/analyze');
const { readJSON } = require('../lib/util');

const USAGE = `simpilot — shared iOS simulator pool with per-project, per-task SimSlim profiles

Leases
  simpilot acquire  [--project <dir>] [--task <t>] [--features a,b] [--expand] [--profile builtin:<name>|<file>]
                    [--owner <name>] [--owner-pid <pid>] [--ttl <sec>] [--allow-superset] [--no-wait] [--max-wait <sec>] [--device iphone|ipad]
                    [--slot <name>] [--json]
  simpilot heartbeat --token <t> [--ttl <sec>]
  simpilot release  --token <t> [--shutdown]
  simpilot run      [acquire options] [--validate --bundle <id>] [--retry-on-profile-failure] [--shutdown] -- <command…>
                    ({udid} in the command is replaced; SIMPILOT_UDID / SIMPILOT_DESTINATION are exported)
  simpilot validate --token <t> --bundle <id> [--since <time>] [--no-learn]
  simpilot validate --udid <u> --since <time> --bundle <id> [--project <dir> --task <t> | --profile <file>] [--record]

Pool
  simpilot status [--json]          simpilot doctor [--json]          simpilot cleanup [--dry-run]   (reconcile = cleanup)
  simpilot slot shutdown|unquarantine --udid <u>
  simpilot daemon install [--interval 30] | uninstall | status
  simpilot agents install | uninstall | status | show [--file <path>]…
  simpilot compat [--udid <booted pool udid>]

Android (optional APKSim backend)
  simpilot android doctor [--json]
  simpilot android compat [--json] <app.apk>
  simpilot android run [--smoke | --t3] [--timeout <sec>] <app.apk>
  simpilot android add <name> <app.apk> | start [--t3] [--timeout <sec>] [<name>] | list [--json] | remove <name>

Profiles
  simpilot profile features | analyze <dir> | generate <dir>… | list | show <dir|id>
  simpilot profile resolve --project <dir> --task <t> [--features a,b] [--expand]
  simpilot profile override <dir> [--task t] [--add f,..] [--remove f,..] [--profile conservative|minimal|stock|<file>] [--certain|--uncertain] [--clear]
  simpilot profile learned <dir> [--clear]
  simpilot profile status [--project <dir>]
  simpilot profile bench --spec <builtin:minimal|<dir>:<task>>… [--udid <pool udid>] [--window 60]

Tasks: ${Object.keys(profiles.TASKS).join(', ')} (default: full with --project, conservative without).
Exit codes: 0 ok · 2 usage · 3 not owner/lease lost · 4 config · 5 verify/doctor/validation failed · 75 busy/paused (retry later).`;

function parse(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--') { a['--'] = argv.slice(i + 1); break; }
    if (x.startsWith('--')) {
      const k = x.slice(2); const n = argv[i + 1];
      if (k.startsWith('no-')) { a[k.slice(3)] = false; continue; }
      if (n === undefined || n.startsWith('--')) a[k] = true; else { a[k] = a[k] === undefined ? n : [].concat(a[k], n); i++; }
    } else a._.push(x);
  }
  return a;
}
const list = v => (v === undefined || v === true || v === false ? [] : [].concat(v).flatMap(s => String(s).split(',')).map(s => s.trim()).filter(Boolean));
const out = (a, obj, human) => { if (a.json || !human) console.log(JSON.stringify(obj, null, 2)); else human(obj); };
const gb = b => (b / 1024 ** 3).toFixed(2) + ' GiB';
const log = m => process.stderr.write(`[simpilot] ${m}\n`);
const usage = m => Object.assign(new Error(m), { exit: 2 });

/** Profile request from CLI options. */
function profileFromFile(file) {
  const idx = simslim.catalogIndex(simslim.catalog());
  const body = readJSON(path.resolve(file)); const errs = simslim.validateProfile(body, idx);
  if (errs.length) throw usage(`invalid profile ${file}: ${errs.join('; ')}`);
  const disabled = simslim.effectiveDisabled(body, idx);
  return { projectId: null, task: 'custom', file: path.resolve(file), name: body.name || path.basename(file, '.json'), fingerprint: profiles.fingerprint(disabled),
    disabled, doctor: profiles.doctorIdsFor(disabled, idx), features: [], fallback: false, reason: `manual profile ${file}` };
}
function resolveReq(a, { expand = false, extraFeatures = [] } = {}) {
  const project = a.project ? path.resolve(a.project) : undefined;
  const task = a.task || (project ? 'full' : 'conservative');
  if (a.profile) return a.profile.startsWith('builtin:') ? profiles.resolveSpec(a.profile) : profileFromFile(a.profile);
  if (expand || a.expand) return profiles.resolveExpanded({ project, task });
  return profiles.resolve({ project, task, features: [...new Set([...list(a.features), ...extraFeatures])] });
}

/**
 * --device iphone|ipad: the kind of simulator (default iphone).
 * --slot <name|udid>: pin to one pool slot (debugging, data-preservation checks). Agents should not need it.
 */
function withSlot(cfg, a, req) {
  if (a.device !== undefined && !['iphone', 'ipad'].includes(a.device)) throw usage('--device must be iphone or ipad');
  if (a.slot && a.device) throw usage('use either --device or --slot');
  if (!a.slot) {
    const kind = a.device || 'iphone';
    let devs = null;
    try { devs = host.devices(); } catch (e) { if (e.code !== 'observe') throw e; }   // acquire waits until simctl works
    // fail now instead of waiting in the queue for a simulator that does not exist
    const kinds = devs && devs.filter(d => cfg.pool.some(p => p.udid === d.udid)).map(d => d.kind);
    if (kinds?.length && !kinds.includes(kind)) throw Object.assign(new Error(`the pool has no ${kind} simulator`), { exit: 4 });
    return { ...req, deviceKind: kind };
  }
  const s = cfg.pool.find(p => p.name === a.slot || p.udid === a.slot);
  if (!s) throw usage(`--slot ${a.slot} is not a pool slot`);
  return { ...req, pinUdid: s.udid };
}

function ctx() { const cfg = loadConfig(); if (!cfg.pool.length) throw Object.assign(new Error('no pool configured: add {name, udid} entries to "pool" in config.json'), { exit: 4 }); return { cfg, db: dbm.open() }; }

const leaseEnv = x => [
  `SIMPILOT_UDID=${x.udid}`, `SIMPILOT_TOKEN=${x.token}`, `SIMPILOT_DEVICE_NAME=${x.name}`,
  `SIMPILOT_DESTINATION='platform=iOS Simulator,id=${x.udid}'`, `SIMPILOT_PROFILE=${x.profile}`, `SIMPILOT_FINGERPRINT=${x.fingerprint}`,
  `SIMPILOT_VALIDATION=${x.validation.status}`, `SIMPILOT_LEASE_EXPIRES=${x.expiresAt}`].join('\n');

async function acquireCmd(a) {
  const { cfg, db } = ctx();
  const req = withSlot(cfg, a, resolveReq(a));
  let token = null;
  const onSig = sig => () => { if (token) lease.abort(db, token, `signal ${sig}`); process.exit(130); };
  const sigs = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(s => [s, onSig(s)]); for (const [s, h] of sigs) process.on(s, h);
  const r = await lease.acquire(db, cfg, req, {
    owner: a.owner || process.env.SIMPILOT_OWNER || `pid:${process.ppid}`, ownerPid: a['owner-pid'] ? +a['owner-pid'] : undefined, strict: !!a['owner-pid'],
    ttlSec: a.ttl ? +a.ttl : undefined, allowSuperset: a['allow-superset'] ? true : undefined, wait: a.wait !== false,
    maxWaitSec: a['max-wait'] ? +a['max-wait'] : undefined, log, onToken: t => { token = t; },
  });
  for (const [s, h] of sigs) process.off(s, h);
  const res = { ...r, projectId: req.projectId, task: req.task, fallback: req.fallback, reason: req.reason, expandedFrom: req.expandedFrom,
    learned: req.projectId ? (profiles.loadOverrides(req.projectId).learned || []) : [],
    validation: validation.profileStatus(db, req.projectId, req.task, r.fingerprint) };
  out(a, res, x => {
    console.log(leaseEnv(x));
    log(`leased ${x.name} (${x.plan}${x.switched ? ', profile switched' : ''}) profile ${x.profile} [${x.validation.status}${x.fallback ? ', conservative fallback' : ''}]; heartbeat within ${x.leaseTtlSec}s or the lease is recovered`);
  });
}

async function validateCmd(a) {
  const cfg = loadConfig(); const db = dbm.open();
  const idx = simslim.catalogIndex(simslim.catalog());
  let udid, since, req, record = a.record === true, projectId, task, fingerprint;
  if (a.token) {
    const l = lease.leaseByToken(db, a.token); if (!l) throw Object.assign(new Error('no active lease for this token'), { exit: 3 });
    udid = l.udid; since = a.since || l.granted_at; projectId = l.project_id; task = l.task; fingerprint = l.profile_fp;
    req = { disabled: [...simslim.effectiveDisabled(readJSON(l.profile_file), idx)] };
    record = a.record !== false;
  } else {
    if (!a.udid || !a.since) throw usage('validate needs --token, or --udid and --since');
    udid = a.udid; since = a.since;
    req = a.profile ? profileFromFile(a.profile) : profiles.resolve({ project: a.project && path.resolve(a.project), task: a.task || 'full' });
    projectId = req.projectId; task = req.task; fingerprint = req.fingerprint;
  }
  if (!a.bundle) log('warning: no --bundle: app-origin calls cannot be attributed, so the result can only be inconclusive');
  const appProcs = new Set([...list(a['app-process']), ...(a.bundle ? validation.appProcesses(udid, a.bundle) : [])]);
  const res = validation.scan({ udid, since, disabled: new Set(req.disabled), appProcs, idx });
  if (record) Object.assign(res, validation.record(db, res, { projectId, task, fingerprint, bundle: a.bundle, learnFeatures: a.learn !== false }));
  res.profileStatus = validation.profileStatus(db, projectId, task, fingerprint).status;
  if (res.status === 'fail') {
    res.next = 'The profile disabled a service this app run needed. Finish/stop the current test, release, then acquire again: '
      + (res.learned ? `the learned features (${res.learned.features.join(', ')}) now apply automatically to this project/task` : 'use --expand (project full profile)')
      + '. Do not reconfigure a leased simulator.';
    process.exitCode = 5;
  }
  out(a, res, x => {
    console.log(`validation ${x.status.toUpperCase()} — ${x.scannedLines} log lines since ${x.since}; app processes ${x.appProcesses.join(', ') || '(none)'} (${x.appActivityLines} log lines)`);
    for (const h of x.appImpacting) console.log(`  [${h.origin}] ${String(h.count).padStart(4)}× ${h.label.padEnd(36)} (${h.service}) from ${h.process}`);
    console.log(`  background system lookups of disabled services (ignored): ${x.systemNoise.length} distinct`);
    if (x.suggestFeatures.length) console.log(`  app needs: ${x.suggestFeatures.join(', ')}`);
    if (x.advisoryFeatures.length) console.log(`  system UI opened by the app would also use: ${x.advisoryFeatures.join(', ')} (optional)`);
    if (x.learned) console.log(`  learned for ${task}: ${x.learned.features.join(', ')} -> ${x.learned.file}`);
    if (record) console.log(`  profile status: ${x.profileStatus}`);
    if (x.next) console.log(`  next: ${x.next}`);
  });
}

function slotShutdown(db, cfg, udid) {
  const row = db.prepare('SELECT * FROM slots WHERE udid=?').get(udid);
  if (!row || !cfg.pool.some(p => p.udid === udid)) throw usage(`${udid} is not a pool slot`);
  if (row.state !== 'free') throw Object.assign(new Error(`slot is ${row.state}; only free slots can be shut down`), { code: 'busy' });
  const [action] = reconcileLib.applyActions(db, cfg, [{ kind: 'shutdown', udid, name: row.name, why: 'manual shutdown' }], { log });
  if (action.error) throw new slots.SimPilotError(action.errorCode || 'shutdown', action.error);
  if (action.skipped) throw new slots.SimPilotError('busy', action.skipped);
  return action;
}

async function bench(a) {
  const { cfg, db } = ctx();
  const windowSec = +(a.window || 60);
  const results = [];
  for (const spec of list(a.spec)) {
    const req = { ...profiles.resolveSpec(spec), pinUdid: a.udid };
    log(`bench ${spec} -> ${req.name} fp=${req.fingerprint} disabled=${req.disabled.length}`);
    if (a.udid && slots.deviceState(a.udid) === 'Booted') slotShutdown(db, cfg, a.udid);   // cold boots for comparability
    const r = await lease.acquire(db, cfg, req, { owner: 'bench', strict: true, ownerPid: process.pid, log });
    try {
      const fps = []; let procs = 0, pmax = 0, amin = 100; const cpu0 = host.ps(); const t0 = Date.now();
      for (let t = 0; t < windowSec; t += 10) {
        const m = simslim.measure(r.udid); fps.push(m.bytes); procs = m.processes;
        const p = host.pressure(); pmax = Math.max(pmax, p.level); amin = Math.min(amin, p.availPct);
        lease.heartbeat(db, r.token);
        await new Promise(x => setTimeout(x, 10000));
      }
      const cpu1 = host.ps(); const tree = host.simTree(cpu1, r.udid); let d = 0;
      for (const pid of tree) d += Math.max(0, (cpu1.get(pid)?.cpu || 0) - (cpu0.get(pid)?.cpu ?? 0));
      fps.sort((x, y) => x - y);
      const row = { spec, profile: req.name, fingerprint: req.fingerprint, udid: r.udid, disabled: req.disabled.length,
        footprintBytes: fps[Math.floor(fps.length / 2)], min: fps[0], max: fps[fps.length - 1], processes: procs,
        bootReadyMs: r.timings.readyMs, settleMs: r.timings.settleMs, switchMs: r.timings.switchMs || 0, idleCpu: d / ((Date.now() - t0) / 1000), pressureMax: pmax, availPctMin: amin };
      db.prepare(`INSERT INTO profile_bench(ts,fingerprint,profile_name,udid,disabled_count,footprint_bytes,footprint_min,footprint_max,processes,boot_ready_ms,settle_ms,idle_cpu,pressure_max,avail_pct_min,detail)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(Date.now(), row.fingerprint, row.profile, row.udid, row.disabled, row.footprintBytes, row.min, row.max, row.processes,
        row.bootReadyMs ?? null, row.settleMs ?? null, row.idleCpu, row.pressureMax, row.availPctMin, JSON.stringify({ spec, switchMs: row.switchMs }));
      results.push(row);
      log(`  footprint ${gb(row.footprintBytes)} (${row.processes} procs)`);
    } finally {
      lease.release(db, cfg, r.token, { shutdown: true });
      await new Promise(x => setTimeout(x, (cfg.cooldown.rebootSec + 5) * 1000));
    }
  }
  out(a, results, rs => { for (const r of rs) console.log(`${r.spec.padEnd(40)} ${r.fingerprint} disabled=${String(r.disabled).padStart(3)} footprint=${gb(r.footprintBytes)} procs=${r.processes}`); });
}

function printStatus(s) {
  const g = s.gate.open === false ? `CLOSED (${s.gate.reason || s.gate.holdReason})` : 'open';
  if (s.observeError) console.log(`HOST OBSERVATION FAILED: ${s.observeError} (nothing is granted or shut down until it works)`);
  console.log(`booted ${s.capacity.booted}/${s.capacity.max} · pressure ${s.pressure.level} · available ${s.pressure.availPct}% · swap ${s.pressure.swapUsedMB} MB · boot gate ${g} · boot lock ${s.bootLock ? s.bootLock.owner : 'free'} · reconciler ${s.daemon.loaded ? 'loaded' : 'NOT loaded'}`);
  for (const x of s.slots) {
    const l = x.lease;
    console.log(`  ${x.name.padEnd(12)} ${x.udid}  ${(x.kind || '?').padEnd(6)} ${x.state.padEnd(11)} ${x.device.padEnd(8)} ${(x.profile || 'unknown').slice(0, 38).padEnd(38)}${x.validation && x.validation !== 'static' ? ` [${x.validation}]` : ''}`
      + (l ? `  lease:${l.owner} ${l.phase}${l.task ? ` task=${l.task}` : ''}${l.expiresInSec !== null ? ` expires ${l.expiresInSec}s` : ''}${l.strict && !l.ownerAlive ? ' (owner pid gone)' : ''}` : '')
      + (x.idleSec !== null ? `  idle ${x.idleSec}s` : '') + (x.hostRefs.length ? `  in use: ${x.hostRefs.join(',')}` : '')
      + (x.pendingShutdown ? '  shutdown pending' : '') + (x.note ? `  note: ${x.note}` : ''));
  }
  for (const q of s.queue) console.log(`  queue #${q.position} ${q.owner} ${q.profile} ${q.state} ${q.waitedSec}s${q.reason ? ` — ${q.reason}` : ''}`);
  for (const e of s.external) console.log(`  external   ${e.udid}  ${e.name} [${e.set}] (counts toward capacity, never touched)`);
}

async function main() {
  if (process.argv[2] === 'android') {
    process.exitCode = await require('../lib/android').command(process.argv.slice(3));
    return;
  }
  const a = parse(process.argv.slice(2));
  const [cmd, sub, ...rest] = a._;
  if (!cmd || a.help || cmd === 'help') { console.log(USAGE); return; }
  switch (cmd) {
    case 'acquire': return acquireCmd(a);
    case 'heartbeat': { const { db } = ctx(); if (!a.token) throw usage('--token required'); return out(a, lease.heartbeat(db, a.token, { ttlSec: a.ttl ? +a.ttl : undefined }), x => console.log(`lease on ${x.name} extended until ${x.expiresAt}`)); }
    case 'release': {
      const { cfg, db } = ctx(); if (!a.token) throw usage('--token required');
      return out(a, lease.release(db, cfg, a.token, { shutdown: !!a.shutdown }), x => console.log(`released ${x.name}${x.shutdown ? ' (shut down)' : ''}${x.note ? `\n  ${x.note}` : ''}`));
    }
    case 'run': {
      const cmdArgs = a['--']; if (!cmdArgs?.length) throw usage('run needs a command after --');
      const { cfg, db } = ctx();
      const r = await runCommand(db, cfg, o => withSlot(cfg, a, resolveReq(a, o)), {
        owner: a.owner || `run:${path.basename(cmdArgs[0])}`, ttlSec: a.ttl ? +a.ttl : undefined, allowSuperset: a['allow-superset'] ? true : undefined,
        maxWaitSec: a['max-wait'] ? +a['max-wait'] : undefined, wait: a.wait !== false, validate: !!a.validate, bundle: a.bundle,
        appProcesses: list(a['app-process']), retryOnProfileFailure: !!a['retry-on-profile-failure'], shutdown: !!a.shutdown }, cmdArgs, log);
      if (a.json) console.log(JSON.stringify(r, null, 2));
      process.exitCode = r.code; return;
    }
    case 'validate': return validateCmd(a);
    case 'status': { const { cfg, db } = ctx(); return out(a, report.status(db, cfg), printStatus); }
    case 'doctor': {
      const { cfg, db } = ctx(); const r = report.doctor(db, cfg);
      if (!r.ok) process.exitCode = 4;
      return out(a, r, x => { for (const c of x.checks) console.log(`${{ ok: 'ok  ', warn: 'WARN', fail: 'FAIL' }[c.status]} ${c.id.padEnd(22)} ${c.detail}`); });
    }
    case 'cleanup': case 'reconcile': {
      const { cfg, db } = ctx();
      if (a.quiet) daemon.rotateLog();
      const stamp = m => log(`${new Date().toISOString()} ${m}`);
      const r = reconcileLib.reconcile(db, cfg, { dryRun: !!a['dry-run'], log: a.quiet ? stamp : log });
      if (a.quiet) return;
      return out(a, r, x => {
        if (x.skipped) return console.log(x.skipped);
        const acts = x.actions.filter(y => x.dryRun || y.kind !== 'skip');
        if (!acts.length) console.log('nothing to do');
        for (const y of acts) console.log(`${x.dryRun ? 'would ' : ''}${y.kind.padEnd(14)} ${(y.name || y.id || '').toString().padEnd(10)} ${y.why}${y.skipped ? ` (skipped: ${y.skipped})` : ''}${y.error ? ` (error: ${y.error})` : ''}`);
      });
    }
    case 'slot': {
      const { cfg, db } = ctx(); if (!a.udid) throw usage('--udid required');
      if (sub === 'shutdown') return out(a, slotShutdown(db, cfg, a.udid), null);
      if (sub === 'unquarantine') {
        const r = db.prepare(`UPDATE slots SET state='free', note=NULL, verified_fp=NULL, updated_at=? WHERE udid=? AND state='quarantined'`).run(Date.now(), a.udid);
        dbm.event(db, a.udid, 'unquarantine', {});
        return out(a, { udid: a.udid, unquarantined: r.changes === 1 }, null);
      }
      break;
    }
    case 'daemon':
      if (sub === 'install') return out(a, daemon.install({ intervalSec: +(a.interval || 30) }), null);
      if (sub === 'uninstall') return out(a, daemon.uninstall(), null);
      if (sub === 'status') return out(a, daemon.status(), null);
      break;
    case 'agents': {
      const files = a.file ? [].concat(a.file).map(f => path.resolve(f)) : undefined;
      if (sub === 'install') return out(a, agents.install(files), null);
      if (sub === 'uninstall') return out(a, agents.uninstall(files), null);
      if (sub === 'status') return out(a, agents.status(files), null);
      if (sub === 'show') return console.log(agents.block());
      break;
    }
    case 'compat': {
      const r = simslim.compat({ bootedUdid: a.udid });
      return out(a, r, x => { console.log(`simslim ${x.version} — ${x.supported ? 'tested series' : 'UNTESTED version'}`); for (const c of x.checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.cmd}${c.note ? ` (${c.note})` : ''}`); if (!x.checks.every(c => c.ok)) process.exitCode = 4; });
    }
    case 'profile': switch (sub) {
      case 'features': return out(a, FEATURES, F => { for (const [id, f] of Object.entries(F)) console.log(`${id.padEnd(20)} ${f.desc}\n${' '.repeat(21)}keep: ${[...(f.keep.categories || []).map(c => 'category:' + c), ...(f.keep.labels || [])].join(', ') || '(core services only)'}  tasks: ${f.groups.join(',') || '-'}`); });
      case 'analyze': return out(a, analyze(rest[0] || '.'), x => {
        console.log(`${x.projectId} [${x.types.join('+')}] iOS app: ${x.iosApp}; scanned ${x.stats.scanned} files (${x.stats.testFiles} test)`);
        for (const [f, e] of Object.entries(x.features)) console.log(`  ${f.padEnd(20)} ${e.conf.padEnd(6)} ${e.evidence.map(v => `${v.kind}:${v.file}«${v.match}»`).slice(0, 2).join('  ')}`);
        if (x.uncertain) console.log(`  UNCERTAIN -> conservative fallback for non-minimal tasks: ${x.uncertainReasons.join('; ')}`);
      });
      case 'generate': {
        const res = (rest.length ? rest : ['.']).map(p => profiles.generate(p).manifest);
        return out(a, res, ms => { for (const m of ms) { console.log(`${m.projectId}${m.uncertain ? ' (uncertain: conservative fallback)' : ''}`); for (const [t, e] of Object.entries(m.tasks)) console.log(`  ${t.padEnd(13)} ${e.fingerprint} disabled=${String(e.disabledCount).padStart(3)}${e.fallback ? ' FALLBACK' : ''}  features: ${e.features.join(',') || '-'}`); } });
      }
      case 'resolve': return out(a, resolveReq(a), r => console.log(`${r.name}\n  file ${r.file}\n  fingerprint ${r.fingerprint}, disabled ${r.disabled.length}${r.fallback ? ', conservative fallback' : ''}${r.expandedFrom ? `, expanded from ${r.expandedFrom}` : ''}\n  doctor ${r.doctor.join(',') || '-'}${r.reason ? `\n  ${r.reason}` : ''}`));
      case 'list': return out(a, profiles.listProjects(), ms => { for (const m of ms) console.log(`${m.projectId.padEnd(30)} ${m.root}${m.uncertain ? '  (uncertain)' : ''}`); });
      case 'show': { const m = profiles.listProjects().find(x => x.projectId === rest[0] || x.root === path.resolve(rest[0] || '.')); if (!m) throw usage('unknown project (run `profile generate` first)'); return out(a, m, null); }
      case 'override': {
        const r = profiles.setOverride(rest[0] || '.', { task: a.task, add: list(a.add), remove: list(a.remove), profile: a.profile === true ? '' : a.profile,
          certain: a.certain ? true : a.uncertain ? false : undefined, clear: !!a.clear });
        profiles.generate(rest[0] || '.');
        return out(a, r, x => console.log(`overrides saved: ${x.file}\n${JSON.stringify(x.overrides, null, 2)}`));
      }
      case 'learned': {
        const id = profiles.projectId(path.resolve(rest[0] || '.'));
        if (a.clear) { validation.clearLearned(id); profiles.generate(rest[0] || '.'); return out(a, { projectId: id, cleared: true }, null); }
        return out(a, validation.loadLearned(id), null);
      }
      case 'status': {
        const db = dbm.open(); const id = a.project ? profiles.projectId(path.resolve(a.project)) : null;
        const rows = db.prepare(`SELECT * FROM profile_status ${id ? 'WHERE project_id=?' : ''} ORDER BY project_id, task`).all(...(id ? [id] : []));
        return out(a, rows, rs => { if (!rs.length) console.log('no runtime validations recorded (all profiles are static/inferred)'); for (const r of rs) console.log(`${r.project_id.padEnd(30)} ${r.task.padEnd(13)} ${r.fingerprint} ${r.status.padEnd(12)} runs=${r.runs} ${new Date(r.last_run_at).toISOString()}`); });
      }
      case 'bench': return bench(a);
    }
  }
  throw usage(`unknown command: ${a._.join(' ')}\n\n${USAGE}`);
}

const EXIT = { usage: 2, 'not-owner': 3, 'no-slot': 75, gate: 75, busy: 75, 'boot-lock': 75, 'boot-lock-lost': 75,
  observe: 75, timeout: 75, cancelled: 75, resources: 75, verify: 5, doctor: 5, boot: 5, shutdown: 5, log: 5 };
if (require.main === module) main().catch(e => {
  process.stderr.write(`simpilot: ${e.message}\n`);
  if (e.detail && process.env.SIMPILOT_DEBUG) process.stderr.write(JSON.stringify(e.detail, null, 2) + '\n');
  process.exitCode = e.exit || EXIT[e.code] || 1;
});

module.exports = { parse };
