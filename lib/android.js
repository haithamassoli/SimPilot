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
const { acquireLock, lockStaleReason, releaseLock, SimPilotError } = require('./slots');
const { HOME, readJSON, run, writeJSONAtomic } = require('./util');

const LOCK = 'android-apksim';
// Not in Application Support: APKSim's control channel splits a command at spaces, and it is given paths in here.
const DEVICES_DIR = process.env.SIMPILOT_ANDROID_DIR || path.join(HOME, '.local', 'share', 'simpilot', 'android');
const deviceLock = name => `android-device:${name}`;
const deviceDir = name => path.join(DEVICES_DIR, name);
const USAGE = `simpilot android doctor [--json]
simpilot android compat [--json] <app.apk>
simpilot android run [--smoke | --t3] [--timeout <sec>] <app.apk>
simpilot android add <name> <app.apk>            create a kept device, or give it a new build (its data stays)
simpilot android start [--t3] [--timeout <sec>] [<name>]   run a kept device (default: the first free one)
simpilot android list [--json]
simpilot android remove <name>                   delete a kept device and its data`;
const INSTALL = 'Install APKSim using the Homebrew instructions at https://apksim.dev/latest/installation/.';

function pressureBlock(cfg, pressure) {
  return pressure.unknown || criticalCheck(cfg, pressure);
}

function installedVersion(binary) {
  const result = run(binary, ['--version'], { timeout: 5000 });
  return result.code === 0 && /^apksim \d+\.\d+\.\d+\b/.test(result.stdout.trim()) ? result.stdout.trim() : null;
}

function deviceNames() {
  return (fs.existsSync(DEVICES_DIR) ? fs.readdirSync(DEVICES_DIR) : [])
    .filter(name => fs.existsSync(path.join(deviceDir(name), 'app.apk'))).sort();
}

function checkName(name) {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name))
    throw new SimPilotError('usage', 'a device name is 1 to 32 lowercase letters, digits, "-" or "_", and starts with a letter or digit');
  return name;
}

function knownDevice(name) {
  if (!deviceNames().includes(checkName(name)))
    throw new SimPilotError('usage', `no Android device named ${name}; see "simpilot android list"`);
  return name;
}

/** Change a kept device's files only while nothing runs it. */
function withDevice(name, what, fn) {
  const db = open();
  const token = randomUUID();
  let locked = false;
  try {
    locked = acquireLock(db, deviceLock(name), token, `simpilot android ${what}`, 60000);
    if (!locked) throw new SimPilotError('busy', `Android device ${name} is running; stop it first`);
    return fn();
  } finally {
    try { if (locked) releaseLock(db, deviceLock(name), token); } finally { db.close(); }
  }
}

function addDevice(name, apk) {
  withDevice(name, 'add', () => {
    const dir = deviceDir(name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const next = path.join(dir, 'app.apk.new');
    fs.copyFileSync(apk, next, fs.constants.COPYFILE_FICLONE);
    writeJSONAtomic(path.join(dir, 'device.json'), { source: apk, updatedAt: new Date().toISOString() });
    fs.renameSync(next, path.join(dir, 'app.apk'));
  });
}

function listDevices() {
  const db = open();
  try {
    return deviceNames().map(name => {
      const lock = db.prepare('SELECT * FROM locks WHERE name=?').get(deviceLock(name));
      const running = !!lock && !lockStaleReason(lock, Date.now());
      const { source, updatedAt } = readJSON(path.join(deviceDir(name), 'device.json'), {});
      const serial = running ? readJSON(path.join(deviceDir(name), 'session.json'), {}).serial ?? null : null;
      return { name, running, serial, source: source ?? null, updatedAt: updatedAt ?? null };
    });
  } finally { db.close(); }
}

async function startDevice(binary, name, options) {
  const names = name ? [knownDevice(name)] : deviceNames();
  if (!names.length) throw new SimPilotError('usage', 'no Android devices yet; create one with "simpilot android add <name> <app.apk>"');
  for (const device of names) {
    try { return await runApk(binary, null, { ...options, device }); }
    catch (error) { if (name || error.code !== 'busy') throw error; }
  }
  throw new SimPilotError('busy', 'every Android device is running');
}

async function runApk(binary, apk, { smoke, t3, timeout, cfg, device }) {
  const adb = t3 || !!device;
  const lock = device ? deviceLock(device) : LOCK;
  const db = open();
  const token = randomUUID();
  let state;
  let locked = false;
  try {
    locked = acquireLock(db, lock, token, device ? 'simpilot android start' : 'simpilot android run', 60000);
    if (!locked) throw new SimPilotError('busy', device ? `Android device ${device} is already running` : 'another SimPilot Android session is running');
    const why = pressureBlock(cfg, host.pressure());
    if (why) throw new SimPilotError('resources', `APKSim launch paused: ${why}`);
    const t3Bridge = t3 ? require('./apksim-grpc') : null;
    const hub = t3Bridge?.findHub();

    // APKSim blocks its guest from reading Documents. Stage a copy inside this session's own state.
    // A kept device has its own copy and state, which stay when the session ends.
    let staged;
    if (device) {
      staged = path.join(deviceDir(device), 'app.apk');
      state = path.join(deviceDir(device), 'home');
      fs.mkdirSync(state, { recursive: true, mode: 0o700 });
      fs.rmSync(path.join(deviceDir(device), 'session.json'), { force: true });
    } else {
      state = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'simpilot-android-'));
      staged = path.join(state, 'app.apk');
      fs.copyFileSync(apk, staged, fs.constants.COPYFILE_FICLONE);
    }
    // T3's Agent Device relaunches and reinstalls the app, which APKSim refuses with --no-relaunch-on-exit.
    // A restart keeps the same process, serial and control port, so the display bridge stays connected.
    const args = ['--no-defaults'];
    if (!adb) args.push('--no-relaunch-on-exit');
    if (device) args.push('--avd', device, '--avd-path', deviceDir(device));
    const tokenFile = path.join(state, 'control.token');
    const controlToken = t3 ? randomUUID() : null;
    if (smoke) args.push('--headless', '--exit-after-first-frame', '--no-network');
    else if (t3) {
      fs.writeFileSync(tokenFile, controlToken, { mode: 0o600 });
      args.push('--headless', '--adb', 'emulator', '--control', 'auto', '--control-bind', '127.0.0.1', '--control-token-file', tokenFile);
    } else if (device) args.push('--headless', '--adb', 'emulator');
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
    const child = spawn(binary, [...args, staged], { env, stdio: smoke || adb ? ['inherit', 'pipe', 'pipe'] : 'inherit' });
    let firstFrame = false;
    let controlPort;
    let serial;
    let bridge;
    let bridgeError;
    if (smoke || adb) {
      for (const [source, target] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
        let tail = '';
        source.setEncoding('utf8').on('data', chunk => {
          const output = tail + chunk;
          firstFrame ||= /\[apksim\] first-frame\s+\d+ ms/.test(output);
          if (adb && !serial) {
            serial = /\[apksim\] adb device on localhost:\d+ \((emulator-\d+):/.exec(output)?.[1];
            if (serial && device) writeJSONAtomic(path.join(deviceDir(device), 'session.json'), { serial });
          }
          if (t3) {
            controlPort ??= /\[apksim\] control port (\d+)\s/.exec(output)?.[1];
            if (serial && controlPort && firstFrame && !bridge) {
              bridge = t3Bridge.startBridge({ state, name: device, serial, controlPort: +controlPort, token: controlToken })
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
          db.prepare('UPDATE locks SET pid=?, pid_start=? WHERE name=? AND token=?').run(child.pid, pidStart, lock, token);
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
      if (device && locked) fs.rmSync(path.join(deviceDir(device), 'session.json'), { force: true });
      else if (!device && state) fs.rmSync(state, { recursive: true, force: true });
    } finally {
      try { if (locked) releaseLock(db, lock, token); } finally { db.close(); }
    }
  }
}

async function command(argv) {
  const [action, ...args] = argv;
  if (!action || ['-h', '--help', 'help'].includes(action) || args.includes('--help')) { console.log(USAGE); return 0; }
  const json = { json: { type: 'boolean' } };
  const launch = { t3: { type: 'boolean' }, timeout: { type: 'string' } };
  // [options, fewest arguments, most arguments]
  const spec = {
    doctor: [json, 0, 0], compat: [json, 1, 1], run: [{ smoke: { type: 'boolean' }, ...launch }, 1, 1],
    add: [{}, 2, 2], start: [launch, 0, 1], list: [json, 0, 0], remove: [{}, 1, 1],
  };
  if (!Object.hasOwn(spec, action)) throw new SimPilotError('usage', USAGE);
  const [options, fewest, most] = spec[action];
  let parsed;
  try { parsed = parseArgs({ args, options, allowPositionals: true }); }
  catch (error) { throw new SimPilotError('usage', error.message); }
  const { values, positionals } = parsed;
  if (positionals.length < fewest || positionals.length > most) throw new SimPilotError('usage', USAGE);
  if (action === 'list') {
    const devices = listDevices();
    if (values.json) console.log(JSON.stringify(devices, null, 2));
    else if (!devices.length) console.log('no Android devices; create one with "simpilot android add <name> <app.apk>"');
    else for (const d of devices) console.log(`${d.name.padEnd(12)} ${(d.running ? `running ${d.serial ?? '(starting)'}` : 'stopped').padEnd(22)} build added ${d.updatedAt ?? 'unknown'}`);
    return 0;
  }
  if (action === 'remove') {
    const name = knownDevice(positionals[0]);
    withDevice(name, 'remove', () => fs.rmSync(deviceDir(name), { recursive: true, force: true }));
    console.log(`removed ${name} and its data`);
    return 0;
  }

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
  const apk = action === 'start' ? null : path.resolve(positionals[action === 'add' ? 1 : 0]);
  if (apk && (path.extname(apk).toLowerCase() !== '.apk' || !fs.statSync(apk, { throwIfNoEntry: false })?.isFile()))
    throw new SimPilotError('usage', 'pass the path to a local .apk file');
  if (action === 'compat') {
    const result = run(binary, ['compat', ...(values.json ? ['--json'] : []), apk]);
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.code < 0 ? 5 : result.code;
  }
  if (action === 'add') {
    const name = checkName(positionals[0]);
    const existed = deviceNames().includes(name);
    addDevice(name, apk);
    console.log(`${existed ? 'updated the build of' : 'created'} ${name}; run it with: simpilot android start --t3 ${name}`);
    return 0;
  }
  const timeout = values.timeout ?? (values.smoke ? '60' : undefined);
  if (timeout !== undefined && (!/^\d+$/.test(timeout) || +timeout < 1 || +timeout > 2592000))
    throw new SimPilotError('usage', '--timeout must be an integer from 1 to 2592000 seconds');
  if (values.t3 && values.smoke) throw new SimPilotError('usage', '--t3 and --smoke are separate run modes');
  if (values.t3 && (run('ffmpeg', ['-version'], { timeout: 5000 }).code !== 0 || run('adb', ['version'], { timeout: 5000 }).code !== 0))
    throw new SimPilotError('doctor', '--t3 requires adb and ffmpeg on PATH');
  const launchOptions = { smoke: values.smoke, t3: values.t3, timeout, cfg: loadConfig({ write: false }) };
  return action === 'start' ? startDevice(binary, positionals[0], launchOptions) : runApk(binary, apk, launchOptions);
}

module.exports = { command };
