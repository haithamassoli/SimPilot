'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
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
simpilot android run [--smoke | --t3] [--timeout <sec>] <app.apk>`;
const INSTALL = 'Install APKSim using the Homebrew instructions at https://apksim.dev/latest/installation/.';

function pressureBlock(cfg, pressure) {
  return pressure.unknown || criticalCheck(cfg, pressure);
}

function installedVersion(binary) {
  const result = run(binary, ['--version'], { timeout: 5000 });
  return result.code === 0 && /^apksim \d+\.\d+\.\d+\b/.test(result.stdout.trim()) ? result.stdout.trim() : null;
}

async function runApk(binary, apk, { smoke, t3, timeout, cfg }) {
  const db = open();
  const token = randomUUID();
  let state;
  let locked = false;
  try {
    locked = acquireLock(db, LOCK, token, 'simpilot android run', 60000);
    if (!locked) throw new SimPilotError('busy', 'another SimPilot Android session is running');
    const why = pressureBlock(cfg, host.pressure());
    if (why) throw new SimPilotError('resources', `APKSim launch paused: ${why}`);
    const t3Bridge = t3 ? require('./apksim-grpc') : null;
    const hub = t3Bridge?.findHub();

    // APKSim blocks its guest from reading Documents. Stage a copy inside this session's own state.
    state = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'simpilot-android-'));
    const staged = path.join(state, 'app.apk');
    fs.copyFileSync(apk, staged, fs.constants.COPYFILE_FICLONE);
    // T3's Agent Device relaunches and reinstalls the app, which APKSim refuses with --no-relaunch-on-exit.
    // A restart keeps the same process, serial and control port, so the display bridge stays connected.
    const args = ['--no-defaults'];
    if (!t3) args.push('--no-relaunch-on-exit');
    const tokenFile = path.join(state, 'control.token');
    const controlToken = t3 ? randomUUID() : null;
    if (smoke) args.push('--headless', '--exit-after-first-frame', '--no-network');
    else if (t3) {
      fs.writeFileSync(tokenFile, controlToken, { mode: 0o600 });
      args.push('--headless', '--adb', 'emulator', '--control', 'auto', '--control-bind', '127.0.0.1', '--control-token-file', tokenFile);
    } else args.push('--window', 'front');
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
    const child = spawn(binary, [...args, staged], { env, stdio: smoke || t3 ? ['inherit', 'pipe', 'pipe'] : 'inherit' });
    let firstFrame = false;
    let controlPort;
    let serial;
    let bridge;
    let bridgeError;
    if (smoke || t3) {
      for (const [source, target] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
        let tail = '';
        source.setEncoding('utf8').on('data', chunk => {
          const output = tail + chunk;
          firstFrame ||= /\[apksim\] first-frame\s+\d+ ms/.test(output);
          if (t3) {
            serial ??= /\[apksim\] adb device on localhost:\d+ \((emulator-\d+):/.exec(output)?.[1];
            controlPort ??= /\[apksim\] control port (\d+)\s/.exec(output)?.[1];
            if (serial && controlPort && firstFrame && !bridge) {
              bridge = t3Bridge.startBridge({ state, serial, controlPort: +controlPort, token: controlToken })
                .then(async close => {
                  try {
                    await t3Bridge.configureHub(hub, serial);
                    console.error(`[simpilot] APKSim ready in T3 Devices as ${serial}`);
                    return close;
                  } catch (error) {
                    close();
                    throw error;
                  }
                })
                .catch(error => { bridgeError = error; child.kill('SIGTERM'); });
            }
          }
          tail = output.slice(-150);
        });
        if (t3) {
          readline.createInterface({ input: source }).on('line', line => {
            if (!/^\[apksim\] control .* shot --display .*\/t3-frame\.png$/.test(line)) target.write(`${line}\n`);
          });
        } else source.pipe(target, { end: false });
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
      if (t3 && code === 0 && !bridge) throw new SimPilotError('verify', 'APKSim exited before the T3 display bridge could start');
      if (smoke && code === 0 && !firstFrame) throw new SimPilotError('verify', 'APKSim exited without reporting a first frame');
      return code;
    } finally {
      const closeBridge = await bridge;
      closeBridge?.();
      for (const [sig, forward] of handlers) process.off(sig, forward);
      if (bridgeError) throw new SimPilotError('verify', `could not start the T3 display bridge: ${bridgeError.message}`);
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
  const options = action === 'run' ? { smoke: { type: 'boolean' }, t3: { type: 'boolean' }, timeout: { type: 'string' } } : { json: { type: 'boolean' } };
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
  if (values.t3 && values.smoke) throw new SimPilotError('usage', '--t3 and --smoke are separate run modes');
  if (values.t3 && (run('ffmpeg', ['-version'], { timeout: 5000 }).code !== 0 || run('adb', ['version'], { timeout: 5000 }).code !== 0))
    throw new SimPilotError('doctor', '--t3 requires adb and ffmpeg on PATH');
  return runApk(binary, apk, { smoke: values.smoke, t3: values.t3, timeout, cfg: loadConfig({ write: false }) });
}

module.exports = { command };
