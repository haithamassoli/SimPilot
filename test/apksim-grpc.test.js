'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http2 = require('node:http2');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { test } = require('node:test');
const { startBridge } = require('../lib/apksim-grpc');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6XdwLMAAAAASUVORK5CYII=', 'base64');

test('APKSim display bridge registers a scoped, authenticated gRPC endpoint for capture and touch', { timeout: 5000 }, async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'simpilot-grpc-test-'));
  const discoveryDir = path.join(state, 'discovery');
  const commands = [];
  const token = 'example-test-control-token';
  const controller = net.createServer(socket => {
    readline.createInterface({ input: socket }).on('line', line => {
      commands.push(line);
      if (line.startsWith('shot --display ')) fs.writeFileSync(line.slice('shot --display '.length), PNG);
      socket.write('ok\n');
    });
  });
  controller.listen(0, '127.0.0.1');
  await once(controller, 'listening');
  t.after(() => { controller.close(); fs.rmSync(state, { recursive: true, force: true }); });
  const close = await startBridge({ state, serial: 'emulator-5558', controlPort: controller.address().port, token, discoveryDir });
  t.after(close);
  const descriptor = path.join(discoveryDir, `pid_${process.pid}_info.ini`);
  const ini = fs.readFileSync(descriptor, 'utf8');
  assert.match(ini, /^port.serial=5558$/m);
  assert.equal(fs.statSync(descriptor).mode & 0o777, 0o600);
  const port = /^grpc.port=(\d+)$/m.exec(ini)[1];
  const client = http2.connect(`http://127.0.0.1:${port}`);
  t.after(() => client.destroy());

  async function rpc(method, payload = [], secret = token) {
    const stream = client.request({ ':method': 'POST', ':path': `/android.emulation.control.EmulatorController/${method}`, authorization: `Bearer ${secret}` });
    const data = [];
    let status;
    stream.on('trailers', headers => { status = headers['grpc-status']; });
    stream.on('data', chunk => data.push(chunk));
    stream.end(Buffer.from([0, 0, 0, 0, payload.length, ...payload]));
    await once(stream, 'end');
    return { status, data: Buffer.concat(data) };
  }

  assert.equal((await rpc('getScreenshot', [], 'wrong')).status, '16');
  assert.equal(commands.length, 0);
  const screenshot = await rpc('getScreenshot');
  assert.equal(screenshot.status, '0');
  assert.ok(screenshot.data.includes(PNG));
  assert.equal((await rpc('sendTouch', [10, 6, 8, 24, 16, 36, 32, 1])).status, '0');
  assert.equal((await rpc('sendTouch', [10, 4, 8, 24, 16, 36])).status, '0');
  assert.deepEqual(commands.filter(line => line.startsWith('touch ')), ['touch down 24 36', 'touch up 24 36']);
  close();
  assert.equal(fs.existsSync(descriptor), false);
});

test('APKSim display bridge streams raw frames and keeps the stream open while the app restarts', { timeout: 8000 }, async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'simpilot-grpc-raw-'));
  const discoveryDir = path.join(state, 'discovery');
  const sockets = new Set();
  const released = [];
  let color = [30, 20, 10, 255]; // blue, green, red, alpha
  let watching = 0;
  const serve = socket => {
    sockets.add(socket);
    socket.on('error', () => {}).on('close', () => sockets.delete(socket));
    readline.createInterface({ input: socket }).on('line', line => {
      if (line.startsWith('shot --display ')) fs.writeFileSync(line.slice('shot --display '.length), PNG);
      if (line.startsWith('r ')) { released.push(line); return; }
      if (!line.startsWith('framewatch ')) { socket.write('ok\n'); return; }
      watching++;
      const file = `${line.slice('framewatch '.length)}.1`;
      fs.writeFileSync(file, Buffer.from([0, 0, 0, 0, ...color]));
      socket.write(`ok framewatch\ns 1 1 1 2 ${file}\nf 1 1 0 0 0\n`);
    });
  };
  let controller = net.createServer(serve).listen(0, '127.0.0.1');
  await once(controller, 'listening');
  const controlPort = controller.address().port;
  const token = 'example-test-control-token';
  const close = await startBridge({ state, serial: 'emulator-5558', controlPort, token, discoveryDir });
  const port = /^grpc.port=(\d+)$/m.exec(fs.readFileSync(path.join(discoveryDir, `pid_${process.pid}_info.ini`), 'utf8'))[1];
  const client = http2.connect(`http://127.0.0.1:${port}`);
  client.on('error', () => {});
  t.after(() => { client.destroy(); close(); for (const s of sockets) s.destroy(); controller.close(); fs.rmSync(state, { recursive: true, force: true }); });

  const stream = client.request({ ':method': 'POST', ':path': '/android.emulation.control.EmulatorController/streamScreenshot', authorization: `Bearer ${token}` });
  let received = Buffer.alloc(0);
  let ended = false;
  stream.on('data', chunk => { received = Buffer.concat([received, chunk]); }).on('end', () => { ended = true; }).on('error', () => {});
  stream.end(Buffer.from([0, 0, 0, 0, 2, 8, 2]));
  const until = async check => { while (!check()) await new Promise(resolve => setTimeout(resolve, 20)); };
  const image = (...rgb) => Buffer.from([0x22, 3, ...rgb]); // Image.image, field 4

  await until(() => received.includes(image(10, 20, 30)));
  await until(() => released.includes('r 1'));
  assert.deepEqual(fs.readdirSync(state).filter(name => name.startsWith('t3-raw-')), []);

  color = [60, 50, 40, 255];
  controller.close();
  for (const socket of sockets) socket.destroy();
  await once(controller, 'close');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(ended, false);
  controller = net.createServer(serve).listen(controlPort, '127.0.0.1');
  await until(() => received.includes(image(40, 50, 60)));
  assert.equal(watching, 2);
  assert.equal(ended, false);

  stream.close();
  await until(() => sockets.size === 0);
});
