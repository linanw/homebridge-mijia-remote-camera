import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer, get } from 'node:http';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LegacyMediaAdapter } from '../lib/legacy-media.mjs';

const fixture = 'xiaomi://192.168.10.20?model=chuangmi.camera.xiaobai&uid=FAKECAMERA123456&password=PRIVATE_DEVICE_PASSWORD&subtype=fhd';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) { const end = Date.now() + 3000; while (!predicate()) { if (Date.now() >= end) throw Error('condition timeout'); await pause(10); } }
class Child extends EventEmitter {
  constructor() { super(); this.exitCode = null; this.signalCode = null; this.stdin = new PassThrough(); this.stdout = new PassThrough(); this.stderr = new PassThrough(); this.stdio = [this.stdin, this.stdout, this.stderr, new PassThrough()]; }
  kill(signal) { if (this.signalCode || this.exitCode !== null) return; this.signalCode = signal; queueMicrotask(() => this.emit('close', null, signal)); }
}
async function harness(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mijia-legacy-media-test-'));
  const state = { children: [], apiRequests: [], events: [], configs: [], servers: [] };
  const spawn = (binary, args, childOptions) => {
    const child = new Child(); child.args = args; child.options = childOptions; state.children.push(child);
    if (binary === '/test/go2rtc') {
      const configFile = args[args.indexOf('-config') + 1], config = JSON.parse(readFileSync(configFile, 'utf8'));
      state.configs.push({ configFile, config });
      const server = createServer((request, response) => {
        state.apiRequests.push({ url: request.url, auth: request.headers.authorization });
        const expected = 'Basic ' + Buffer.from(config.api.username + ':' + config.api.password).toString('base64');
        if (request.headers.authorization !== expected) { response.writeHead(401); response.end(); return; }
        if (request.url === '/api/streams') { response.end('{}'); return; }
        if (request.url !== '/api/stream.mp4?src=selected&video=h264') { response.writeHead(404); response.end(); return; }
        if (options.rejectMp4) { response.writeHead(500); response.end('PRIVATE_UPSTREAM_ERROR'); return; }
        response.writeHead(200, { 'Content-Type': 'video/mp4' }); response.write(Buffer.alloc(32));
        const timer = setInterval(() => response.write(Buffer.alloc(32)), 25);
        response.once('close', () => clearInterval(timer));
      });
      const address = new URL('http://' + config.api.listen);
      server.listen(Number(address.port), address.hostname); state.servers.push(server);
      child.stdout.write('PRIVATE_BACKEND_LOG ' + fixture); child.stderr.write('PRIVATE_ERROR ' + fixture);
    } else {
      child.keeper = args.includes('-progress');
      child.stdin.on('data', () => {
        if (child.keeper) {
          if (options.autoProgress !== false && !child.sentProgress) { child.sentProgress = true; child.stdio[3].write('frame=3\nprogress=continue\n'); }
        } else child.stdout.write(Buffer.alloc(188, 0x47));
      });
      child.stderr.write('PRIVATE_FFMPEG_ERROR ' + fixture);
    }
    return child;
  };
  const adapter = new LegacyMediaAdapter({ sourceUrl: fixture, go2rtcPath: '/test/go2rtc', ffmpegPath: '/test/ffmpeg',
    temporaryRoot: root, spawn, terminateProcess: async child => child.kill('SIGTERM'),
    onEvent: event => state.events.push(event), startupTimeoutMs: 2000, ...options });
  t.after(async () => {
    await adapter.stop();
    for (const server of state.servers) await new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
    await fs.rm(root, { recursive: true, force: true });
  });
  return { adapter, root, ...state };
}
function request(url, requestPath = '/cam.ts') {
  return new Promise((resolve, reject) => {
    const req = get(new URL(requestPath, url), response => { response.on('error', () => {}); response.on('data', () => {}); resolve({ req, response }); });
    req.on('error', reject);
  });
}

test('rejects public, URL-userinfo and unrelated sources before spawning', () => {
  for (const url of [fixture.replace('192.168.10.20', '8.8.8.8'), fixture.replace('xiaomi://', 'xiaomi://account:secret@'), fixture + '&vendor=cs2', fixture.replace('subtype=fhd', 'subtype=../private'), fixture.replace('camera.xiaobai', 'camera.061a01')]) {
    assert.throws(() => new LegacyMediaAdapter({ sourceUrl: url, go2rtcPath: '/test/go2rtc', ffmpegPath: '/test/ffmpeg' }), { reason: 'unsupported_transport' });
  }
});

test('requires decoded frames and keeps account/device secrets outside argv, events and HTTP routes', async t => {
  const h = await harness(t, { autoProgress: false });
  const starting = h.adapter.start();
  await until(() => h.children.some(child => child.keeper));
  assert.equal(h.adapter.ready, false);
  const keeper = h.children.find(child => child.keeper);
  keeper.stdio[3].write('frame=2\nprogress=continue\n');
  assert.equal(h.adapter.ready, false);
  keeper.stdio[3].write('frame=3\nprogress=continue\n');
  const running = await starting;
  assert.match(running.sourceUrl, /^http:\/\/127\.0\.0\.1:\d+\/cam\.ts$/);
  const { configFile, config } = h.configs[0];
  assert.equal((await fs.stat(path.dirname(configFile))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(configFile)).mode & 0o777, 0o600);
  assert.equal(config.api.local_auth, true); assert.match(config.api.listen, /^127\.0\.0\.1:/);
  assert.equal(config.rtsp.listen, ''); assert.equal(config.webrtc.listen, '');
  for (const child of h.children) { assert.equal(child.options.detached, false); assert.doesNotMatch(child.args.join(' '), /PRIVATE|xiaomi:\/\/|192\.168\.10\.20/); }
  assert.doesNotMatch(JSON.stringify(h.events), /PRIVATE|xiaomi:\/\/|FAKECAMERA/);
  assert.ok(h.apiRequests.every(item => item.auth.startsWith('Basic ')));
  const denied = await request(running.sourceUrl, '/api/streams'); assert.equal(denied.response.statusCode, 404);
  const query = await request(running.sourceUrl, '/cam.ts?src=other'); assert.equal(query.response.statusCode, 404);
  await running.stop(); await running.fatal;
  assert.deepEqual(await fs.readdir(h.root), []);
});

test('each of four viewers has its own remuxer and disconnect does not stop the keeper', async t => {
  const h = await harness(t); const running = await h.adapter.start();
  const viewers = [];
  for (let i = 0; i < 4; i++) { const viewer = await request(running.sourceUrl); assert.equal(viewer.response.statusCode, 200); assert.equal(viewer.response.headers['content-type'], 'video/mp2t'); viewers.push(viewer); }
  const overflow = await request(running.sourceUrl); assert.equal(overflow.response.statusCode, 503);
  const remuxers = h.children.filter(child => child.keeper === false); assert.equal(remuxers.length, 4);
  assert.ok(remuxers.every(child => child.args.includes('copy') && child.args.includes('mpegts')));
  viewers[0].response.destroy(); viewers[0].req.destroy();
  await until(() => h.adapter.jobs.size === 4);
  assert.equal(h.adapter.ready, true); assert.equal(h.children.find(child => child.keeper).signalCode, null);
  const replacement = await request(running.sourceUrl); assert.equal(replacement.response.statusCode, 200);
  for (const viewer of [...viewers, replacement]) { viewer.response.destroy(); viewer.req.destroy(); }
});

test('ready stream failure clears readiness, closes viewers, rejects fatal with a safe reason and removes secrets', async t => {
  const h = await harness(t); const running = await h.adapter.start();
  const viewer = await request(running.sourceUrl);
  const failed = assert.rejects(running.fatal, { reason: 'no_video', message: 'no_video' });
  h.children.find(child => child.keeper).emit('close', 1);
  await failed; await h.adapter.stop();
  assert.equal(h.adapter.ready, false); assert.ok(viewer.response.destroyed || viewer.response.complete);
  assert.ok(h.children.every(child => child.signalCode !== null));
  assert.deepEqual(await fs.readdir(h.root), []);
  assert.deepEqual(h.events.at(-1), { success: false, reason: 'no_video' });
});

test('HTTP upstream errors never publish readiness or their raw body', async t => {
  const h = await harness(t, { rejectMp4: true });
  await assert.rejects(h.adapter.start(), { reason: 'connection_failed' });
  assert.equal(h.adapter.ready, false); assert.doesNotMatch(JSON.stringify(h.events), /PRIVATE|ERROR|xiaomi/);
  assert.deepEqual(await fs.readdir(h.root), []);
});

test('startup timeout and media-stall watchdog stop all owned processes', async t => {
  await t.test('no decoded frames', async t => {
    const h = await harness(t, { autoProgress: false, startupTimeoutMs: 300 });
    await assert.rejects(h.adapter.start(), { reason: 'no_video' }); assert.ok(h.children.every(child => child.signalCode));
  });
  await t.test('progress stalls after ready', async t => {
    const h = await harness(t, { mediaTimeoutMs: 150 }); const running = await h.adapter.start();
    await assert.rejects(running.fatal, { reason: 'no_video' }); await h.adapter.stop(); assert.equal(h.adapter.ready, false);
  });
});

test('abort is honored before setup, during startup and after readiness', async t => {
  await t.test('immediate setup abort', async t => {
    const signal = new AbortController(), h = await harness(t, { signal: signal.signal });
    const starting = h.adapter.start(); signal.abort();
    await assert.rejects(starting, { reason: 'stopped' }); await h.adapter.stop(); assert.deepEqual(await fs.readdir(h.root), []);
  });
  await t.test('startup abort', async t => {
    const signal = new AbortController(), h = await harness(t, { autoProgress: false, signal: signal.signal });
    const starting = h.adapter.start(); await until(() => h.children.some(child => child.keeper)); signal.abort();
    await assert.rejects(starting, { reason: 'stopped' }); await h.adapter.fatal; assert.ok(h.children.every(child => child.signalCode));
  });
  await t.test('ready abort', async t => {
    const signal = new AbortController(), h = await harness(t, { signal: signal.signal }); const running = await h.adapter.start();
    signal.abort(); await running.fatal; await running.stop(); assert.equal(h.adapter.ready, false); assert.deepEqual(await fs.readdir(h.root), []);
  });
});
