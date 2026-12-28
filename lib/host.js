'use strict';
/**
 * Host/simulator observation: simctl device state, process trees, pressure. Read-only.
 * Fail-safe: when simctl or ps cannot be read, devices()/ps() throw an ObserveError (code 'observe') instead of
 * returning an empty picture; an empty picture would look like "nothing running, nothing booted" and invite
 * unsafe shutdowns, quarantines or over-capacity boots. Unreadable memory pressure is reported as `unknown`.
 */
const { run } = require('./util');

class ObserveError extends Error { constructor(msg) { super(msg); this.code = 'observe'; } }
// `lstart` uses the caller's locale and time zone. Record a tagged UTC identity so older local times
// can be recognized and treated as PID-only records without invalidating running operations.
const C_ENV = { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' };
const UTC_START = 'utc:';
const normStart = s => UTC_START + s.trim().replace(/\s+/g, ' ');
const RUNNING = new Set(['Booted', 'Booting']);

function parseCpuTime(s) {
  let days = 0; if (s.includes('-')) { const [d, r] = s.split('-'); days = +d; s = r; }
  return s.split(':').reduce((acc, p) => acc * 60 + parseFloat(p), 0) + days * 86400;
}

/** All processes: pid -> {pid, ppid, cpu (s), start (lstart, identity), cmd}. Throws ObserveError when ps fails. */
function ps() {
  const r = run('ps', ['-A', '-o', 'pid=,ppid=,time=,lstart=,command='], { env: C_ENV });
  const procs = new Map();
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.*)$/.exec(line); if (!m) continue;
    procs.set(+m[1], { pid: +m[1], ppid: +m[2], cpu: parseCpuTime(m[3]), start: normStart(m[4]), cmd: m[5] });
  }
  // plausibility: our own process must be listed, otherwise the listing is not trustworthy
  if (r.code !== 0 || !procs.has(process.pid)) throw new ObserveError(`ps failed (${r.code}): ${(r.stderr || 'own process not listed').slice(-200)}`);
  return procs;
}

/** Start time of a pid: string, null when no such process, undefined when it cannot be determined. */
function procStart(pid) {
  if (!pid) return null;
  const r = run('ps', ['-o', 'lstart=', '-p', String(pid)], { env: C_ENV });
  const s = r.stdout.trim();
  if (r.code === 0 && s) return normStart(s);
  if (r.code === 1 && !s && !r.stderr.trim()) return null;
  return undefined;
}
let selfStartCache;
/** Start time of this process (cached; null if ps is unusable, in which case liveness falls back to the pid). */
function selfStart() { if (selfStartCache === undefined) selfStartCache = procStart(process.pid) ?? null; return selfStartCache; }

/**
 * Is (pid, start) still the same live process? Protects against pid reuse: a recorded start time that differs
 * from the live process's start time means the original process is gone. When the start time cannot be read,
 * the process is treated as alive: uncertainty must never free a lease or reclaim a lock.
 * `procs` (a ps() snapshot) is only used as a positive fast path; misses are re-checked live.
 */
function isAlive(pid, start, procs) {
  if (!pid) return false;
  if (!start?.startsWith(UTC_START)) start = null;
  const p = procs?.get(pid);
  if (p && (!start || !p.start || p.start === start)) return true;
  if (!pidAlive(pid)) return false;
  if (!start) return true;
  const s = procStart(pid);
  return s === undefined ? true : s === start;
}

/** pids of the launchd_sim tree for a device. */
function simTree(procs, udid) {
  const kids = new Map();
  for (const p of procs.values()) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p.pid); }
  const root = [...procs.values()].find(p => p.cmd.includes('launchd_sim') && p.cmd.includes(udid));
  const out = new Set(); if (!root) return out;
  const st = [root.pid];
  while (st.length) { const x = st.pop(); if (out.has(x)) continue; out.add(x); st.push(...(kids.get(x) || [])); }
  return out;
}

/** Classify a host process that references a simulator UDID. */
function refKind(cmd) {
  if (/AgentDeviceRunner|agent-device/i.test(cmd)) return 'agent-device-runner';
  if (/\bxcodebuild\b/.test(cmd)) return 'xcodebuild';
  if (/maestro/i.test(cmd)) return 'maestro';
  if (/\bsimctl\b/.test(cmd)) return 'simctl';
  if (/\bdetox\b|\bappium\b|WebDriverAgent/i.test(cmd)) return 'test-driver';
  return 'other';
}

/**
 * Host processes (outside the simulator itself) that reference the UDID: xcodebuild -destination id=…,
 * agent-device runners, maestro, simctl spawn/launch … Their presence means "in use": never switch/shutdown.
 * SimPilot's own processes (this process, its ancestors and descendants, other simpilot CLIs) are ignored.
 */
function hostRefs(udid, procs = ps()) {
  const tree = simTree(procs, udid);
  const self = new Set(); let p = procs.get(process.pid);
  while (p) { self.add(p.pid); p = procs.get(p.ppid); if (p && self.has(p.pid)) break; }
  const mine = pid => { let q = procs.get(pid), n = 0; while (q && n++ < 64) { if (q.pid === process.pid) return true; q = procs.get(q.ppid); } return false; };
  return [...procs.values()].filter(x => x.cmd.includes(udid) && !tree.has(x.pid) && !self.has(x.pid) && !mine(x.pid)
    && !/\bps -A\b/.test(x.cmd) && !/simslim (measure|status|verify|doctor|version)/.test(x.cmd) && !/\bsimpilot(\.js)?\b/.test(x.cmd))
    .map(x => ({ pid: x.pid, kind: refKind(x.cmd), cmd: x.cmd.slice(0, 160) }));
}

/** Device kind a request can ask for. Anything that is not an iPad counts as an iPhone, the default. */
const deviceKind = d => (/SimDeviceType\.iPad/.test(d.deviceTypeIdentifier || '') ? 'ipad' : 'iphone');

/** All devices across default + testing (Xcode parallel clones) + previews sets. */
function devices() {
  const out = [];
  for (const set of [null, 'testing', 'previews']) {
    const args = set ? ['simctl', '--set', set, 'list', 'devices', '-j'] : ['simctl', 'list', 'devices', '-j'];
    const r = run('xcrun', args, { env: { ...process.env, LC_ALL: 'C', LANG: 'C' } });
    const what = `simctl list devices${set ? ` --set ${set}` : ''}`;
    // Xcode only creates these sets when testing or previews first need them. Other errors are fatal.
    if (set && r.code === 1 && /^Provided set path does not exist(?=[:.\s]|$)/m.test(r.stderr)) continue;
    if (r.code !== 0) throw new ObserveError(`${what} failed (${r.code}): ${r.stderr.slice(-200)}`);
    let j; try { j = JSON.parse(r.stdout); } catch { throw new ObserveError(`${what}: unparseable output`); }
    if (!j?.devices || typeof j.devices !== 'object' || Array.isArray(j.devices)) throw new ObserveError(`${what}: no device list in output`);
    for (const [rt, devs] of Object.entries(j.devices)) {
      if (!Array.isArray(devs)) throw new ObserveError(`${what}: invalid device list for ${rt}`);
      for (const d of devs) {
        if (!d?.udid || typeof d.udid !== 'string' || typeof d.state !== 'string' || typeof d.name !== 'string')
          throw new ObserveError(`${what}: invalid device record for ${rt}`);
        out.push({ udid: d.udid, name: d.name, state: d.state, runtime: rt, set: set || 'default', kind: deviceKind(d) });
      }
    }
  }
  return out;
}

/**
 * Memory pressure (1 normal, 2 warn, 4 critical) and available %.
 * Test hook: SIMPILOT_FAKE_PRESSURE='{"level":4,"availPct":10}', or '@/path/file.json' (re-read on every call).
 */
function pressure() {
  const fake = process.env.SIMPILOT_FAKE_PRESSURE;
  if (fake) return { swapUsedMB: 0, fake: true, ...JSON.parse(fake.startsWith('@') ? require('node:fs').readFileSync(fake.slice(1), 'utf8') : fake) };
  const n = (k, ok) => { const r = run('sysctl', ['-n', k]); const t = r.stdout.trim(); const v = Number(t); return r.code === 0 && t !== '' && ok(v) ? v : null; };
  const level = n('kern.memorystatus_vm_pressure_level', v => [1, 2, 4].includes(v));
  const availPct = n('kern.memorystatus_level', v => Number.isFinite(v) && v >= 0 && v <= 100);
  const sw = /used = ([\d.]+)M/.exec(run('sysctl', ['vm.swapusage']).stdout);
  const out = { level, availPct, swapUsedMB: sw ? +sw[1] : null };
  if (level === null || availPct === null) out.unknown = 'sysctl memory status unreadable';
  return out;
}

const pidAlive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Wait until the device's process tree is quiet: < thresh cores for `need` consecutive samples. */
async function waitSettled(udid, { thresh = 0.35, need = 3, interval = 5000, max = 240000 } = {}) {
  const t0 = Date.now(); let prev = null, ok = 0, samples = [];
  while (Date.now() - t0 < max) {
    let procs; try { procs = ps(); } catch { prev = null; ok = 0; await new Promise(r => setTimeout(r, interval)); continue; }   // best effort
    const tree = simTree(procs, udid); const now = Date.now();
    const cpu = new Map([...tree].map(pid => [pid, procs.get(pid)?.cpu || 0]));
    if (prev && tree.size) {
      // per-pid delta (a new pid counts from 0); exited pids drop out instead of producing negative deltas
      let d = 0; for (const [pid, c] of cpu) d += Math.max(0, c - (prev.cpu.get(pid) ?? 0));
      const cores = d / ((now - prev.t) / 1000);
      samples.push(cores);
      ok = cores < thresh ? ok + 1 : 0;
      if (ok >= need) return { settled: true, ms: now - t0 - (need - 1) * interval, samples };
    }
    prev = { cpu, t: now };
    await new Promise(r => setTimeout(r, interval));
  }
  return { settled: false, ms: Date.now() - t0, samples };
}

module.exports = { ObserveError, RUNNING, ps, procStart, selfStart, isAlive, simTree, hostRefs, refKind, devices, pressure, pidAlive, waitSettled };
