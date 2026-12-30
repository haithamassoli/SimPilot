'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const cli = path.resolve(__dirname, '../bin/simpilot.js');
const appleSilicon = process.platform === 'darwin' && process.arch === 'arm64';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simpilot-android-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'apksim');
  const apk = path.join(dir, 'my app.apk');
  fs.writeFileSync(apk, 'app bytes');
  fs.writeFileSync(binary, `#!/usr/bin/env node
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    if (args[0] === '--version') { console.log('apksim 0.101.0'); process.exit(0); }
    if (args[0] === 'compat') { console.log(JSON.stringify(args)); process.exit(0); }
    if (fs.readFileSync(args.at(-1), 'utf8') !== 'app bytes') process.exit(31);
    if (process.env.APKSIM_NOCACHE) process.exit(32);
    console.log(JSON.stringify({ args, state: process.env.APKSIM_HOME, standby: process.env.APKSIM_STANDBY }));
    if (args.includes('--adb')) {
      console.log('[apksim] control port 9 (fake)');
      console.log('[apksim] adb device on localhost:5555 (emulator-5554: adb -s emulator-5554 shell)');
      console.error('[apksim] first-frame            13 ms');
      setInterval(() => {}, 1000);
    } else if (args.includes('--headless')) {
      if (args[args.indexOf('--timeout') + 1] === '1') process.exit(124);
      if (args[args.indexOf('--timeout') + 1] !== '2') console.error('[apksim] first-frame            13 ms');
    } else {
      setInterval(() => {}, 1000);
    }
  `, { mode: 0o755 });
  const env = {
    ...process.env, SIMPILOT_APKSIM: binary, SIMPILOT_DB: path.join(dir, 'state.db'),
    SIMPILOT_ANDROID_DIR: path.join(dir, 'devices'),
    SIMPILOT_FAKE_PRESSURE: '{"level":1,"availPct":60}', APKSIM_NOCACHE: 'caller-setting',
  };
  const cmd = (args, extraEnv) => spawnSync(process.execPath, [cli, 'android', ...args], {
    env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 10000,
  });
  return { apk, cmd, dir, env };
}

test('Android doctor and compatibility do not require an iOS pool', { skip: !appleSilicon }, t => {
  const { apk, cmd } = fixture(t);
  const doctor = cmd(['doctor', '--json']);
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.equal(JSON.parse(doctor.stdout).version, 'apksim 0.101.0');
  const compat = cmd(['compat', '--json', apk]);
  assert.equal(compat.status, 0, compat.stderr);
  assert.deepEqual(JSON.parse(compat.stdout), ['compat', '--json', apk]);
});

test('Android smoke requires a rendered frame, propagates timeouts, and removes staged state', { skip: !appleSilicon }, t => {
  const { apk, cmd } = fixture(t);
  const result = cmd(['run', '--smoke', apk]);
  assert.equal(result.status, 0, result.stderr);
  const { args, state, standby } = JSON.parse(result.stdout);
  assert.deepEqual(args, [
    '--no-defaults', '--no-relaunch-on-exit', '--headless', '--exit-after-first-frame', '--no-network',
    '--timeout', '60', path.join(state, 'app.apk'),
  ]);
  assert.equal(standby, 'cold');
  assert.equal(fs.existsSync(state), false);
  assert.equal(fs.readFileSync(apk, 'utf8'), 'app bytes');
  assert.equal(cmd(['run', '--smoke', '--timeout', '1', apk]).status, 124);
  const premature = cmd(['run', '--smoke', '--timeout', '2', apk]);
  assert.equal(premature.status, 5);
  assert.match(premature.stderr, /without reporting a first frame/);
});

test('Android launch defers on critical or unknown pressure and on a held slot', { skip: !appleSilicon, timeout: 15000 }, async t => {
  const { apk, cmd, env } = fixture(t);
  for (const pressure of ['{"level":4,"availPct":10}', '{"unknown":"no observation"}']) {
    const blocked = cmd(['run', '--smoke', apk], { SIMPILOT_FAKE_PRESSURE: pressure });
    assert.equal(blocked.status, 75, blocked.stderr);
    assert.equal(blocked.stdout, '');
  }
  const child = spawn(process.execPath, [cli, 'android', 'run', apk], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM'); });
  let state;
  for await (const chunk of child.stdout) {
    state = JSON.parse(chunk.toString()).state;
    break;
  }
  assert.ok(state);
  const busy = cmd(['run', '--smoke', apk]);
  assert.equal(busy.status, 75, busy.stderr);
  assert.match(busy.stderr, /another SimPilot Android session/);
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [143, null]);
  assert.equal(fs.existsSync(state), false);
  assert.equal(cmd(['run', '--smoke', apk]).status, 0);
});

test('Android --t3 registers the display with the hub and lets the app be relaunched', { skip: !appleSilicon, timeout: 15000 }, async t => {
  const { apk, dir, env } = fixture(t);
  const bin = path.join(dir, 'bin');
  const hubDir = path.join(dir, 'hub');
  fs.mkdirSync(bin);
  fs.mkdirSync(hubDir);
  for (const tool of ['adb', 'ffmpeg']) fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const requests = [];
  const hub = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; }).on('end', () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.end(JSON.stringify({ ok: true, inputSource: 'grpc' }));
    });
  }).listen(0, '127.0.0.1');
  await once(hub, 'listening');
  t.after(() => hub.close());
  const { port } = hub.address();
  fs.writeFileSync(path.join(hubDir, `server-${port}.json`), JSON.stringify({ pid: process.pid, token: 'example-hub-token', port }));

  const child = spawn(process.execPath, [cli, 'android', 'run', '--t3', apk], {
    env: { ...env, HOME: dir, PATH: `${bin}:${env.PATH}`, SIMPILOT_T3_HUB_DIR: hubDir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM'); });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  while (!stderr.includes('ready in T3 Devices as emulator-5554')) {
    assert.equal(child.exitCode, null, stderr);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const { args, state } = JSON.parse(stdout.split('\n')[0]);
  assert.ok(!args.includes('--no-relaunch-on-exit'), 'APKSim refuses force-stop and install with this option');
  assert.equal(args[args.indexOf('--control-bind') + 1], '127.0.0.1');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'PUT');
  assert.match(requests[0].url, /device=emulator-5554$/);
  assert.equal(requests[0].auth, 'Bearer example-hub-token');
  const running = path.join(dir, '.android', 'avd', 'running');
  assert.equal(fs.readdirSync(running).length, 1);
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [143, null]);
  assert.equal(fs.existsSync(state), false);
  assert.deepEqual(fs.readdirSync(running), []);
});

test('Android devices keep their data between sessions until they are removed', { skip: !appleSilicon, timeout: 25000 }, async t => {
  const { apk, cmd, dir, env } = fixture(t);
  const list = () => JSON.parse(cmd(['list', '--json']).stdout);
  assert.equal(cmd(['start']).status, 2, 'no device yet');
  assert.equal(cmd(['add', '../escape', apk]).status, 2);
  assert.equal(cmd(['remove', '..']).status, 2);
  for (const name of ['one', 'two']) assert.equal(cmd(['add', name, apk]).status, 0);
  assert.deepEqual(list().map(d => [d.name, d.running]), [['one', false], ['two', false]]);

  const start = async (...args) => {
    const child = spawn(process.execPath, [cli, 'android', 'start', ...args], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = once(child, 'close');
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM'); });
    let output = '';
    for await (const chunk of child.stdout) {
      output += chunk;
      if (output.includes('emulator-5554')) break;
    }
    return { ...JSON.parse(output.split('\n')[0]), stop: () => { child.kill('SIGTERM'); return closed; } };
  };
  const one = await start();
  assert.equal(one.state, path.join(dir, 'devices', 'one', 'home'));
  assert.equal(one.args[one.args.indexOf('--avd') + 1], 'one');
  assert.ok(!one.state.includes(' '), 'APKSim control commands split at spaces');
  fs.writeFileSync(path.join(one.state, 'saved'), 'app data');
  const two = await start();
  assert.equal(two.state, path.join(dir, 'devices', 'two', 'home'), 'a start without a name takes the next free device');

  for (const args of [['start'], ['start', 'one'], ['add', 'one', apk], ['remove', 'one']]) {
    const busy = cmd(args);
    assert.equal(busy.status, 75, busy.stderr);
  }
  assert.deepEqual(list().map(d => [d.running, d.serial]), [[true, 'emulator-5554'], [true, 'emulator-5554']],
    'a refused command leaves the running session alone');

  await Promise.all([one.stop(), two.stop()]);
  assert.deepEqual(list().map(d => [d.running, d.serial]), [[false, null], [false, null]]);
  assert.equal(cmd(['add', 'one', apk]).status, 0);
  const again = await start('one');
  assert.equal(fs.readFileSync(path.join(again.state, 'saved'), 'utf8'), 'app data', 'a new build keeps the data');
  await again.stop();

  assert.equal(cmd(['remove', 'one']).status, 0);
  assert.equal(fs.existsSync(path.join(dir, 'devices', 'one')), false);
  assert.deepEqual(list().map(d => d.name), ['two']);
});
