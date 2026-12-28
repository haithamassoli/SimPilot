'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { tmp, project } = require('./helpers');
const { machMap } = require('../lib/machmap');

test('machMap reads the configured runtime when the caller names none', t => {
  // not the built-in default, which is not installed here: looking it up would give an empty map
  const runtime = 'com.apple.CoreSimulator.SimRuntime.iOS-99-1';
  const runtimeRoot = project('runtime', {
    'System/Library/LaunchDaemons/com.apple.exampled.plist': {
      plist: { Label: 'com.apple.exampled', MachServices: { 'com.apple.example.service': true } },
    },
  });
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  const runtimes = JSON.stringify({ runtimes: [{ identifier: runtime, runtimeRoot, buildversion: '99A1' }] });
  fs.writeFileSync(path.join(bin, 'xcrun'), `#!/bin/sh\ncat <<'JSON'\n${runtimes}\nJSON\n`, { mode: 0o755 });
  const config = path.join(tmp, 'machmap-config.json');
  fs.writeFileSync(config, JSON.stringify({ runtime, pool: [] }));

  const { PATH, SIMPILOT_CONFIG } = process.env;
  t.after(() => {
    process.env.PATH = PATH;
    if (SIMPILOT_CONFIG === undefined) delete process.env.SIMPILOT_CONFIG; else process.env.SIMPILOT_CONFIG = SIMPILOT_CONFIG;
  });
  process.env.PATH = `${bin}:${PATH}`;
  process.env.SIMPILOT_CONFIG = config;

  assert.deepEqual(machMap(), { 'com.apple.example.service': 'com.apple.exampled' });
});
