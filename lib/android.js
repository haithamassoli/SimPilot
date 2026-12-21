'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { loadConfig } = require('./config');
const { open } = require('./db');
const host = require('./host');
const { criticalCheck } = require('./resources');
const { acquireLock, releaseLock, SimPilotError } = require('./slots');
const { run } = require('./util');

const LOCK = 'android-apksim';
const USAGE = `simpilot android doctor [--json]
simpilot android compat [--json] <app.apk>
simpilot android run [--smoke] [--timeout <sec>] <app.apk>`;
const INSTALL = 'Install APKSim using the Homebrew instructions at https://apksim.dev/latest/installation/.';

function pressureBlock(cfg, pressure) {
  return pressure.unknown || criticalCheck(cfg, pressure);
}

function installedVersion(binary) {
  const result = run(binary, ['--version'], { timeout: 5000 });
  return result.code === 0 && /^apksim \d+\.\d+\.\d+\b/.test(result.stdout.trim()) ? result.stdout.trim() : null;
}

async function runApk(binary, apk, { smoke, timeout, cfg }) {
  const db = open();
  const token = randomUUID();
  let state;
  let locked = false;
  try {
    locked = acquireLock(db, LOCK, token, 'simpilot android run', 60000);
    if (!locked) throw new SimPilotError('busy', 'another SimPilot Android session is running');
    const why = pressureBlock(cfg, host.pressure());
    if (why) throw new SimPilotError('resources', `APKSim launch paused: ${why}`);

    // APKSim blocks its guest from reading Documents. Stage a copy inside this session's own state.
    state = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'simpilot-android-'));
    const staged = path.join(state, 'app.apk');
    fs.copyFileSync(apk, staged, fs.constants.COPYFILE_FICLONE);
    const args = ['--no-defaults', '--no-relaunch-on-exit'];
    if (smoke) args.push('--headless', '--exit-after-first-frame', '--no-network');
    else args.push('--window', 'front');
    if (timeout) args.push('--timeout', String(timeout));

    // Keep an isolated, cold foreground process with its sandbox enabled and no background training.
    const env = {};
    for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    Object.assign(env, {
      APKSIM_HOME: state, APKSIM_NO_PIN: '1', APKSIM_STANDBY: 'cold', APKSIM_STANDBY_REFILL: '0',
      APKSIM_APK_AOT_AUTO: '0', APKSIM_DEVICE_PROFILE: '',
    });
    const child = spawn(binary, [...args, staged], { env, stdio: smoke ? ['inherit', 'pipe', 'pipe'] : 'inherit' });
    let firstFrame = false;
    if (smoke) {
      for (const [source, target] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
        let tail = '';
        source.setEncoding('utf8').on('data', chunk => {
          firstFrame ||= /\[apksim\] first-frame\s+\d+ ms/.test(tail + chunk);
          tail = (tail + chunk).slice(-80);
        });
        source.pipe(target, { end: false });
      }
    }
    const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(sig => [sig, () => child.kill(sig)]);
    for (const [sig, forward] of handlers) process.on(sig, forward);
    const done = new Promise((resolve, reject) => {
      child.once('error', error => reject(new SimPilotError('verify', `cannot start APKSim: ${error.message}`)));
      child.once('close', (code, sig) => resolve(code ?? (128 + (os.constants.signals[sig] || 1))));
    });
    try {
      try {
        // A killed wrapper leaves the slot occupied while its APKSim process is still alive.
        if (child.pid) {
          const pidStart = host.procStart(child.pid) ?? null;
          db.prepare('UPDATE locks SET pid=?, pid_start=? WHERE name=? AND token=?').run(child.pid, pidStart, LOCK, token);
        }
      } catch (error) {
        child.kill('SIGTERM');
        await done.catch(() => {});
        throw error;
      }
      const code = await done;
      if (smoke && code === 0 && !firstFrame) throw new SimPilotError('verify', 'APKSim exited without reporting a first frame');
      return code;
    } finally {
      for (const [sig, forward] of handlers) process.off(sig, forward);
    }
  } finally {
    try {
      if (state) fs.rmSync(state, { recursive: true, force: true });
    } finally {
      try { if (locked) releaseLock(db, LOCK, token); } finally { db.close(); }
    }
  }
}

async function command(argv) {
  const [action, ...args] = argv;
  if (!action || ['-h', '--help', 'help'].includes(action) || args.includes('--help')) { console.log(USAGE); return 0; }
  if (!['doctor', 'compat', 'run'].includes(action)) throw new SimPilotError('usage', USAGE);
  const options = action === 'run' ? { smoke: { type: 'boolean' }, timeout: { type: 'string' } } : { json: { type: 'boolean' } };
  let parsed;
  try { parsed = parseArgs({ args, options, allowPositionals: true }); }
  catch (error) { throw new SimPilotError('usage', error.message); }
  const { values, positionals } = parsed;
  if (positionals.length !== (action === 'doctor' ? 0 : 1)) throw new SimPilotError('usage', USAGE);

  const supportedHost = process.platform === 'darwin' && process.arch === 'arm64';
  const binary = process.env.SIMPILOT_APKSIM || 'apksim';
  const version = supportedHost ? installedVersion(binary) : null;
  const issue = !supportedHost ? 'APKSim integration requires macOS and arm64 Node.js.' : !version ? INSTALL : null;
  if (action === 'doctor') {
    const pressure = supportedHost ? pressureBlock(loadConfig({ write: false }), host.pressure()) : null;
    if (values.json) console.log(JSON.stringify({ ok: !issue, version, issue, pressure }, null, 2));
    else console.log([issue || version, pressure && `Launch paused: ${pressure}`].filter(Boolean).join('\n'));
    return issue ? 5 : 0;
  }
  if (issue) throw new SimPilotError('doctor', issue);
  const apk = path.resolve(positionals[0]);
  if (path.extname(apk).toLowerCase() !== '.apk' || !fs.statSync(apk, { throwIfNoEntry: false })?.isFile())
    throw new SimPilotError('usage', 'pass the path to a local .apk file');
  if (action === 'compat') {
    const result = run(binary, ['compat', ...(values.json ? ['--json'] : []), apk]);
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.code < 0 ? 5 : result.code;
  }
  const timeout = values.timeout ?? (values.smoke ? '60' : undefined);
  if (timeout !== undefined && (!/^\d+$/.test(timeout) || +timeout < 1 || +timeout > 2592000))
    throw new SimPilotError('usage', '--timeout must be an integer from 1 to 2592000 seconds');
  return runApk(binary, apk, { smoke: values.smoke, timeout, cfg: loadConfig({ write: false }) });
}

module.exports = { command };
