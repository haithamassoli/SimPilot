'use strict';

const { execFile } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http2 = require('node:http2');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

const LOCAL = '127.0.0.1';
const SERVICE = '/android.emulation.control.EmulatorController/';
const PNG = 0;
const RGB = 2;
const FRAME_MS = 33;
const RESTART_MS = 20000;

function findHub() {
  const dir = process.env.SIMPILOT_T3_HUB_DIR || path.join(os.homedir(), '.t3', 'userdata', 'device', 'hub');
  const candidates = [];
  for (const name of fs.readdirSync(dir, { throwIfNoEntry: false }) || []) {
    const port = Number(/^server-(\d+)\.json$/.exec(name)?.[1]);
    if (!port || port > 65535) continue;
    try {
      const { pid, token, port: recordedPort } = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 1 || port !== recordedPort || typeof token !== 'string' || !token) continue;
      process.kill(pid, 0);
      candidates.push({ port, token });
    } catch { /* An exited hub can leave stale discovery metadata. */ }
  }
  if (candidates.length !== 1) throw new Error('start one local T3 Device Hub before using --t3 (open the Devices panel)');
  return candidates[0];
}

async function configureHub({ port, token }, serial) {
  const url = new URL('/vendor/serve-emu/api/stream-mode', `http://${LOCAL}:${port}`);
  url.searchParams.set('device', serial);
  const result = await fetch(url, {
    method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'grpc-screenshot', inputSource: 'grpc', grpcImageMode: 'rgb888' }),
  });
  const body = await result.json();
  if (!result.ok || !body.ok || body.inputSource !== 'grpc')
    throw new Error(`T3 Device Hub could not start the APKSim stream: ${body.error || result.status}`);
}

// Subset of Android Emulator's protobuf schema used by the hub's screenshot and input RPCs.
function varint(value) {
  const bytes = [];
  while (value > 127) { bytes.push((value % 128) | 128); value = Math.floor(value / 128); }
  bytes.push(value);
  return Buffer.from(bytes);
}
const int = (field, value) => Buffer.concat([varint(field * 8), varint(value)]);
const bytes = (field, value) => Buffer.concat([varint(field * 8 + 2), varint(value.length), value]);

function decode(buffer) {
  let at = 0;
  const read = () => {
    let value = 0;
    for (let scale = 1; at < buffer.length && scale <= 2 ** 49; scale *= 128) {
      const byte = buffer[at++];
      value += (byte & 127) * scale;
      if (byte < 128) return value;
    }
    throw new Error('invalid protobuf integer');
  };
  const fields = [];
  while (at < buffer.length) {
    const tag = read();
    if (tag % 8 === 0) fields.push([tag >> 3, read()]);
    else if (tag % 8 === 2) {
      const length = read();
      if (length > buffer.length - at) throw new Error('truncated protobuf field');
      fields.push([tag >> 3, buffer.subarray(at, at + length)]);
      at += length;
    } else throw new Error('unsupported protobuf field');
  }
  return fields;
}

function frame(message) {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(message.length, 1);
  return Buffer.concat([header, message]);
}

async function request(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 65536) throw new Error('request too large');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  if (size < 5 || body[0] !== 0 || body.readUInt32BE(1) !== size - 5) throw new Error('invalid gRPC request');
  return decode(body.subarray(5));
}

async function control(port, token, command) {
  const socket = net.createConnection({ host: LOCAL, port });
  socket.setTimeout(4000, () => socket.destroy(new Error('APKSim control request timed out')));
  const lines = readline.createInterface({ input: socket, crlfDelay: Infinity });
  const replies = lines[Symbol.asyncIterator]();
  try {
    await once(socket, 'connect');
    socket.write(`auth ${token}\n`);
    if ((await replies.next()).value !== 'ok') throw new Error('APKSim control authentication failed');
    socket.write(`${command}\n`);
    const reply = (await replies.next()).value;
    if (!reply || reply.startsWith('error:')) throw new Error(reply || 'APKSim returned no reply');
  } finally {
    lines.close();
    socket.destroy();
  }
}

// APKSim's `framewatch FILE` feed: raw BGRA frames in a file shared with the app, sent only when the screen changes.
// https://github.com/aglose/apksim/blob/main/runtime/src/main/java/dev/apksim/SharedFrames.java
async function watchFrames({ port, token, file, onFrame, onEnd }) {
  const socket = net.createConnection({ host: LOCAL, port });
  const lines = readline.createInterface({ input: socket, crlfDelay: Infinity });
  let fd;
  let size;
  let newest;
  let busy = false;
  let ended = false;
  const release = frameNumber => { if (!ended) socket.write(`r ${frameNumber}\n`); };
  const end = () => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    lines.close();
    socket.destroy();
    if (fd !== undefined) fs.closeSync(fd);
    onEnd();
  };
  const pump = async () => {
    if (busy) return;
    busy = true;
    try {
      while (newest && !ended) {
        const started = Date.now();
        const { number, index } = newest;
        const { width, height } = size;
        newest = undefined;
        const pixels = width * height;
        const bgra = Buffer.allocUnsafe(pixels * 4);
        const read = fs.readSync(fd, bgra, 0, bgra.length, index * bgra.length);
        release(number);
        if (read !== bgra.length) throw new Error('short APKSim frame');
        const rgb = Buffer.allocUnsafe(pixels * 3);
        for (let from = 0, to = 0; from < bgra.length; from += 4, to += 3) {
          rgb[to] = bgra[from + 2];
          rgb[to + 1] = bgra[from + 1];
          rgb[to + 2] = bgra[from];
        }
        onFrame({ rgb, width, height });
        await delay(Math.max(1, FRAME_MS - (Date.now() - started)));
      }
    } catch (error) {
      console.error(`[simpilot] APKSim frames: ${error.message}`);
      end();
    } finally { busy = false; }
  };
  const timer = setTimeout(() => socket.destroy(), 4000);
  let step = 0;
  return new Promise((resolve, reject) => {
    // Recent Node.js versions also report a socket's error on its readline interface.
    socket.on('error', () => {});
    lines.on('error', () => {});
    socket.once('close', () => { end(); reject(new Error('APKSim frame feed is unavailable')); });
    socket.once('connect', () => socket.write(`auth ${token}\n`));
    lines.on('line', line => {
      if (ended) return;
      const words = line.split(' ');
      if (step === 0) {
        if (line !== 'ok') { socket.destroy(); return; }
        step = 1;
        socket.write(`framewatch ${file}\n`);
      } else if (step === 1) {
        if (line !== 'ok framewatch') { socket.destroy(); return; }
        step = 2;
        clearTimeout(timer);
        resolve(end);
      } else if (words[0] === 's') {
        const next = `${file}.${Number(words[1])}`;
        try {
          if (newest) newest = undefined;
          if (fd !== undefined) fs.closeSync(fd);
          fd = undefined;
          fd = fs.openSync(next, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          fs.rmSync(next, { force: true });
          size = { width: Number(words[2]), height: Number(words[3]) };
        } catch (error) {
          console.error(`[simpilot] APKSim frames: ${error.message}`);
          socket.destroy();
        }
      } else if (words[0] === 'f' && fd !== undefined) {
        if (newest) release(newest.number);
        newest = { number: Number(words[1]), index: Number(words[2]) };
        pump();
      }
    });
  });
}

async function startBridge({ state, name = 'APKSim', serial, controlPort, token, discoveryDir = path.join(os.homedir(), '.android', 'avd', 'running') }) {
  const portNumber = /^emulator-(\d+)$/.exec(serial)?.[1];
  if (!portNumber) throw new Error('APKSim has no emulator serial');

  let screenshot;
  let seq = 0;
  let pointerDown = false;
  let inputQueue = Promise.resolve();
  const send = command => control(controlPort, token, command);
  const imagePath = path.join(state, 't3-frame.png');
  const sessions = new Set();

  async function capture() {
    await send(`shot --display ${imagePath}`);
    const png = await fs.promises.readFile(imagePath);
    return { png, width: png.readUInt32BE(16), height: png.readUInt32BE(20), seq: ++seq };
  }

  async function image(format) {
    // Share each capture between simultaneous readers and bound refresh frequency.
    if (!screenshot) {
      screenshot = capture();
      const current = screenshot;
      const clear = () => { if (screenshot === current) screenshot = undefined; };
      current.then(() => setTimeout(clear, 125).unref(), clear);
    }
    const captured = await screenshot;
    const { png, width, height, seq: number } = captured;
    if (format === RGB && !captured.rgb) {
      captured.rgb = new Promise((resolve, reject) => {
        const decoder = execFile('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'png_pipe', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], {
          encoding: 'buffer', timeout: 3500, maxBuffer: 24 * 1024 * 1024,
        }, (error, stdout) => error ? reject(error) : resolve(stdout));
        decoder.stdin.on('error', () => {});
        decoder.stdin.end(png);
      });
    }
    const pixels = format === RGB ? await captured.rgb : png;
    return frame(Buffer.concat([bytes(1, Buffer.concat([int(1, format), int(3, width), int(4, height)])), bytes(4, pixels), int(5, number)]));
  }

  // One raw feed is shared by every RGB stream, and runs only while there is one.
  let feedCount = 0;
  let feedId = 0;
  let feedEndedAt = 0;
  let stopFeed;
  let latest;
  const waiters = new Set();
  const wake = () => { for (const resolve of waiters) resolve(); waiters.clear(); };

  async function openFeed() {
    if (stopFeed) return stopFeed.then(() => true, () => false);
    let opened = false;
    const starting = watchFrames({
      port: controlPort, token, file: path.join(state, `t3-raw-${++feedId}`),
      onFrame: raw => { latest = { ...raw, seq: ++seq }; wake(); },
      onEnd: () => { if (stopFeed === starting) { stopFeed = undefined; latest = undefined; } if (opened) feedEndedAt = Date.now(); wake(); },
    });
    stopFeed = starting;
    try { await starting; opened = true; return true; } catch { return false; }
  }

  async function streamRaw(stream) {
    const open = () => !stream.closed && !stream.destroyed;
    feedCount++;
    try {
      if (!await openFeed()) return false;
      // The feed starts at the next change, so show the current screen first.
      if (!latest) stream.write(await image(RGB));
      let sent = 0;
      while (open() && stopFeed) {
        if (latest && latest.seq !== sent && !stream.writableNeedDrain) {
          const { rgb, width, height, seq: number } = latest;
          sent = number;
          stream.write(frame(Buffer.concat([bytes(1, Buffer.concat([int(1, RGB), int(3, width), int(4, height)])), bytes(4, rgb), int(5, number)])));
        } else {
          let resolve;
          const next = new Promise(done => { resolve = done; waiters.add(done); });
          await Promise.race([next, delay(stream.writableNeedDrain ? 10 : 500)]);
          waiters.delete(resolve);
        }
      }
      return !open();
    } finally {
      if (--feedCount === 0 && stopFeed) {
        const stopping = stopFeed;
        stopping.then(stop => { if (feedCount === 0) stop(); }, () => {});
      }
    }
  }

  const server = http2.createServer();
  server.on('session', session => {
    sessions.add(session);
    session.on('error', () => {});
    session.once('close', () => sessions.delete(session));
  });
  server.on('stream', async (stream, headers) => {
    stream.on('error', () => {});
    let status = '0';
    const reply = () => stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': status }));
    try {
      reply();
      if (headers.authorization !== `Bearer ${token}`) { status = '16'; return; }
      const query = await request(stream);
      const fields = new Map(query);
      const method = String(headers[':path']).slice(SERVICE.length);
      if (headers[':method'] !== 'POST' || !String(headers[':path']).startsWith(SERVICE)) { status = '12'; return; }
      if (method === 'getScreenshot' || method === 'streamScreenshot') {
        const format = fields.get(1) ?? PNG;
        if (![PNG, RGB].includes(format) || fields.has(6)) { status = '12'; return; }
        let lastFrameAt = Date.now();
        do {
          try {
            // Without the raw feed (an older APKSim, or while the app restarts), poll screenshots until it is back.
            if (method === 'streamScreenshot' && format === RGB) {
              if (await streamRaw(stream)) return;
              if (stream.closed || stream.destroyed) return;
            }
            const data = await image(format);
            if (stream.closed || stream.destroyed) return;
            if (!stream.writableNeedDrain) stream.write(data);
            lastFrameAt = Date.now();
          } catch (error) {
            // A relaunch or reinstall closes the control port for a few seconds. Keep the viewer's stream open.
            if (method !== 'streamScreenshot' || Date.now() - Math.max(lastFrameAt, feedEndedAt) > RESTART_MS) throw error;
          }
          if (method === 'streamScreenshot') await delay(200);
        } while (method === 'streamScreenshot' && !stream.closed && !stream.destroyed);
      } else if (method === 'sendTouch' || method === 'sendKey') {
        const task = inputQueue.then(async () => {
          if (method === 'sendTouch') {
            for (const [field, point] of query) {
              if (field !== 1 || !Buffer.isBuffer(point)) continue;
              const touch = new Map(decode(point));
              if (touch.get(3) || pointerDown === false && !touch.get(4)) continue;
              const down = Boolean(touch.get(4));
              const x = touch.get(1) ?? 0;
              const y = touch.get(2) ?? 0;
              if (!Number.isInteger(x) || !Number.isInteger(y) || x > 16384 || y > 16384) throw new Error('invalid touch coordinates');
              await send(`touch ${down ? (pointerDown ? 'move' : 'down') : 'up'} ${x} ${y}`);
              pointerDown = down;
            }
          } else if ((fields.get(2) ?? 0) === 2) {
            const text = fields.get(5);
            const key = fields.get(4)?.toString();
            if (Buffer.isBuffer(text) && text.length) await send(`type64 ${text.toString('base64')}`);
            else if (key === 'GoBack' || key === 'Escape') await send('back');
          }
        });
        inputQueue = task.catch(() => {});
        await task;
        stream.write(frame(Buffer.alloc(0)));
      } else status = '12';
    } catch (error) {
      if (!stream.closed && !stream.destroyed) {
        status = '13';
        console.error(`[simpilot] APKSim display: ${error.message}`);
      }
    } finally {
      if (!stream.closed && !stream.destroyed) stream.end();
    }
  });

  const descriptor = path.join(discoveryDir, `pid_${process.pid}_info.ini`);
  const close = () => {
    for (const session of sessions) session.destroy();
    server.close();
    fs.rmSync(descriptor, { force: true });
  };
  try {
    server.listen(0, LOCAL);
    await once(server, 'listening');
    fs.mkdirSync(discoveryDir, { recursive: true });
    fs.writeFileSync(descriptor, `port.serial=${portNumber}\ngrpc.port=${server.address().port}\ngrpc.token=${token}\navd.name=${name}\n`, { flag: 'wx', mode: 0o600 });
    return close;
  } catch (error) {
    for (const session of sessions) session.destroy();
    server.close();
    throw error;
  }
}

module.exports = { startBridge, findHub, configureHub };
