'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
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
    if (args.includes('--headless')) {
      if (args[args.indexOf('--timeout') + 1] === '1') process.exit(124);
      if (args[args.indexOf('--timeout') + 1] !== '2') console.error('[apksim] first-frame            13 ms');
    } else {
      setInterval(() => {}, 1000);
    }
  `, { mode: 0o755 });
  const env = {
    ...process.env, SIMPILOT_APKSIM: binary, SIMPILOT_DB: path.join(dir, 'state.db'),
    SIMPILOT_FAKE_PRESSURE: '{"level":1,"availPct":60}', APKSIM_NOCACHE: 'caller-setting',
  };
  const cmd = (args, extraEnv) => spawnSync(process.execPath, [cli, 'android', ...args], {
    env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 10000,
  });
  return { apk, cmd, env };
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
