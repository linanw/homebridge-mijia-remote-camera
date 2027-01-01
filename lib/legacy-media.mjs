import { EventEmitter } from 'node:events';
import { spawn as spawnProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLegacyPtz } from './legacy-ptz.mjs';

const fault = reason => Object.assign(new Error(reason), { reason });
const PRIVATE_MODEL = 'chuangmi.camera.xiaobai';
const QUERY_FIELDS = new Set(['model', 'uid', 'password', 'sign', 'device_public', 'client_public', 'client_private', 'subtype']);

function source(value) {
  try {
    if (typeof value !== 'string' || value.length > 32768) throw 0;
    const url = new URL(value), octets = url.hostname.split('.').map(Number);
    if (url.protocol !== 'xiaomi:' || url.username || url.password || url.port || url.hash || !['', '/'].includes(url.pathname)
      || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(url.hostname) || octets.some(x => x > 255)
      || !(octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) || (octets[0] === 192 && octets[1] === 168))) throw 0;
    for (const key of url.searchParams.keys()) if (!QUERY_FIELDS.has(key) || url.searchParams.getAll(key).length !== 1) throw 0;
    if (url.searchParams.get('model') !== PRIVATE_MODEL || !/^[A-Za-z0-9_-]{1,128}$/.test(url.searchParams.get('uid') || '')) throw 0;
    if (url.searchParams.has('subtype') && !['fhd', 'hd', 'sd', 'auto'].includes(url.searchParams.get('subtype'))) throw 0;
    if (url.searchParams.has('sign')) {
      if (!/^[A-Za-z0-9+/=_-]{1,4096}$/.test(url.searchParams.get('sign') || '') || url.searchParams.has('password')) throw 0;
      for (const key of ['device_public', 'client_public', 'client_private']) if (!/^[a-fA-F0-9]{64}$/.test(url.searchParams.get(key) || '')) throw 0;
    } else if (!url.searchParams.get('password') || url.searchParams.get('password').length > 512
      || /[\x00-\x1f\x7f]/.test(url.searchParams.get('password'))
      || ['device_public', 'client_public', 'client_private'].some(key => url.searchParams.has(key))) throw 0;
    // Upstream chooses MISS using a substring test rather than the query parser.
    if (url.href.includes('vendor')) throw 0;
    return url.href;
  } catch { throw fault('unsupported_transport'); }
}
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer(); server.once('error', () => reject(fault('port_in_use')));
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(fault('port_in_use')) : resolve(port)); });
  });
}
function childClosed(child, milliseconds) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const done = value => { clearTimeout(timer); child.off('close', closed); resolve(value); };
    const closed = () => done(true), timer = setTimeout(() => done(false), milliseconds);
    child.once('close', closed);
  });
}
async function terminate(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const signal = kind => { try { child.kill(kind); } catch {} };
  signal('SIGTERM'); if (!await childClosed(child, 1000)) signal('SIGKILL'); await childClosed(child, 1000);
}

/**
 * Video-only legacy LAN backend. The device password stays in a private config;
 * authenticated go2rtc MP4 responses go to FFmpeg stdin, never through argv.
 * Its sole public media endpoint matches the existing HomeKit/Matter contract.
 */
export class LegacyMediaAdapter extends EventEmitter {
  constructor({ sourceUrl, go2rtcPath, ffmpegPath, port = 0, onEvent, spawn = spawnProcess,
    choosePort = freePort, terminateProcess = terminate, startupTimeoutMs = 45000,
    mediaTimeoutMs = 12000, maxClients = 4, temporaryRoot = os.tmpdir(), signal, ptzExecutable, ptzGuard } = {}) {
    super();
    this.sourceUrl = source(sourceUrl);
    if (![go2rtcPath, ffmpegPath].every(p => typeof p === 'string' && path.isAbsolute(p))
      || !Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) throw fault('runtime_unavailable');
    this.go2rtcPath = go2rtcPath; this.ffmpegPath = ffmpegPath; this.port = port;
    this.onEvent = onEvent; this.spawn = spawn; this.choosePort = choosePort; this.terminateProcess = terminateProcess;
    this.startupTimeoutMs = Math.max(100, Math.min(180000, startupTimeoutMs));
    this.mediaTimeoutMs = Math.max(100, Math.min(30000, mediaTimeoutMs));
    this.maxClients = Math.max(1, Math.min(4, Math.floor(maxClients) || 4));
    this.signal = signal;
    if (ptzExecutable && ptzGuard) this.ptz = createLegacyPtz({ executable: ptzExecutable, source: this.sourceUrl,
      guard: ptzGuard, ready: () => this.ready && !this.closed });
    this.temporaryRoot = temporaryRoot; this.children = new Set(); this.jobs = new Set(); this.responses = new Set();
    this.closed = false; this.ready = false; this.started = false;
    this.fatal = new Promise((resolve, reject) => { this.resolveFatal = resolve; this.rejectFatal = reject; });
    this.fatal.catch(() => {});
  }
  event(value) { try { this.onEvent?.(value); } catch {} this.emit('status', value); }
  fail(reason) {
    if (this.closed || this.failure) return;
    this.failure = fault(reason); this.ready = false;
    this.event({ success: false, reason }); this.rejectFatal(this.failure); this.rejectReady?.(this.failure);
    void this.stop();
  }
  launch(binary, args, progress = false) {
    let child;
    try { child = this.spawn(binary, args, { detached: false, stdio: progress ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'], env: { ...process.env, AV_LOG_FORCE_NOCOLOR: '1' } }); }
    catch { throw fault('runtime_unavailable'); }
    this.children.add(child); child.once('close', () => this.children.delete(child));
    child.once('error', () => {});
    // Raw upstream diagnostics can contain URLs, credentials and packet bytes.
    let diagnosticBytes = 0;
    for (const stream of [child.stderr, ...(!progress ? [child.stdout] : [])]) stream?.on('data', chunk => {
      diagnosticBytes += chunk.length;
      if (diagnosticBytes > 1048576) void this.terminateProcess(child);
    });
    return child;
  }
  apiRequest(requestPath, callback) {
    return httpRequest({ host: '127.0.0.1', port: this.apiPort, path: requestPath, method: 'GET',
      headers: { Authorization: this.authorization, 'User-Agent': 'MijiaLegacyMedia/1' } }, callback);
  }
  async waitApi(deadline) {
    while (!this.closed && Date.now() < deadline) {
      const available = await new Promise(resolve => {
        const request = this.apiRequest('/api/streams', response => { response.resume(); resolve(response.statusCode === 200); });
        request.on('error', () => resolve(false)); request.setTimeout(750, () => request.destroy()); request.end();
      });
      if (available) return;
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    throw fault(this.closed ? 'stopped' : 'connection_failed');
  }
  connectInput(job) {
    const request = this.apiRequest('/api/stream.mp4?src=selected&video=h264', response => {
      if (job.closed || this.closed) { response.destroy(); return; }
      job.inputResponse = response;
      if (response.statusCode !== 200 || !String(response.headers['content-type'] || '').startsWith('video/mp4')) {
        response.resume(); job.abort('connection_failed'); return;
      }
      response.once('error', () => job.abort('connection_failed'));
      response.once('aborted', () => job.abort('connection_failed'));
      response.pipe(job.child.stdin);
    });
    job.request = request;
    request.on('error', () => job.abort('connection_failed'));
    request.setTimeout(this.mediaTimeoutMs, () => job.abort('no_video'));
    request.end();
  }
  mediaJob(response) {
    const keeper = !response;
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-analyzeduration', '1000000', '-probesize', '2000000',
      ...(keeper ? ['-threads', '1'] : []), '-f', 'mp4', '-i', 'pipe:0', '-map', '0:v:0', '-an', '-sn', '-dn',
      ...(keeper ? ['-vf', 'fps=1,scale=16:16', '-progress', 'pipe:3', '-stats_period', '1', '-f', 'null', 'pipe:1']
        : ['-c:v', 'copy', '-mpegts_flags', '+resend_headers', '-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts', 'pipe:1'])];
    const child = this.launch(this.ffmpegPath, args, true);
    const job = { child, clientResponse: response, keeper, closed: false };
    job.abort = reason => {
      if (job.closed || this.closed) return;
      if (keeper) this.fail(reason);
      else {
        if (!response.headersSent) { response.writeHead(503); response.end(); } else response.destroy();
        void this.closeJob(job);
      }
    };
    this.jobs.add(job);
    child.once('error', () => job.abort('runtime_unavailable'));
    child.once('close', () => job.abort('no_video'));
    child.stdin?.once('error', () => job.abort('connection_failed'));
    if (keeper) {
      let buffer = '';
      child.stdout?.resume();
      child.stdio?.[3]?.on('data', chunk => {
        buffer += chunk.toString('ascii'); if (buffer.length > 8192) { job.abort('invalid_backend_response'); return; }
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
          if (!/^frame=\d{1,12}$/.test(line)) continue;
          const frame = Number(line.slice(6));
          if (frame > (job.frames || 0)) { job.frames = frame; this.lastFrameAt = Date.now(); }
          if (frame >= 3 && !this.ready && !this.closed) {
            this.ready = true;
            if (this.ptz) this.event({ success: true, event: 'control_ready', controlPort: this.port, controlToken: this.ptz.token });
            this.event({ success: true, event: 'ready', videoReceived: true, port: this.port, codec: 'H264' });
            this.resolveReady?.(`http://127.0.0.1:${this.port}/cam.ts`);
          }
        }
      });
    } else {
      child.stdio?.[3]?.resume();
      child.stdout?.on('data', chunk => {
        if (job.closed || this.closed) return;
        if (!response.headersSent) response.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store', Connection: 'close' });
        if (!response.write(chunk)) {
          child.stdout.pause();
          job.drainTimer = setTimeout(() => { response.destroy(); void this.closeJob(job); }, 5000);
          response.once('drain', () => { clearTimeout(job.drainTimer); job.drainTimer = null; if (!job.closed && !this.closed) child.stdout.resume(); });
        }
      });
      response.once('close', () => { void this.closeJob(job); });
    }
    this.connectInput(job);
    return job;
  }
  async closeJob(job) {
    if (job.closed) return; job.closed = true; this.jobs.delete(job);
    clearTimeout(job.drainTimer);
    job.request?.destroy(); job.inputResponse?.destroy(); job.clientResponse?.destroy(); job.child.stdin?.destroy();
    await this.terminateProcess(job.child).catch(() => {});
  }
  async start() {
    if (this.starting) return this.starting;
    if (this.started || this.closed) throw fault('runtime_closed');
    this.started = true;
    this.abort = () => { void this.stop(); };
    this.signal?.addEventListener('abort', this.abort, { once: true });
    if (this.signal?.aborted) { await this.stop(); throw fault('stopped'); }
    this.starting = this.begin();
    return this.starting;
  }
  async begin() {
    const deadline = Date.now() + this.startupTimeoutMs;
    try {
      this.directory = await fs.mkdtemp(path.join(this.temporaryRoot, 'mijia-legacy-media-'));
      if (this.closed) throw fault('stopped');
      await fs.chmod(this.directory, 0o700);
      this.apiPort = await this.choosePort();
      if (this.closed) throw fault('stopped');
      const password = randomBytes(32).toString('hex');
      this.authorization = 'Basic ' + Buffer.from('viewer:' + password).toString('base64');
      const config = { api: { listen: `127.0.0.1:${this.apiPort}`, username: 'viewer', password, local_auth: true },
        rtsp: { listen: '' }, webrtc: { listen: '' }, log: { level: 'error', format: 'json' },
        ffmpeg: { bin: this.ffmpegPath }, streams: { selected: [this.sourceUrl] } };
      const configFile = path.join(this.directory, 'go2rtc.json');
      await fs.writeFile(configFile, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
      this.sourceUrl = undefined;
      if (this.closed) throw fault('stopped');
      this.backend = this.launch(this.go2rtcPath, ['-config', configFile]);
      this.backend.once('error', () => this.fail('runtime_unavailable'));
      this.backend.once('close', () => { if (!this.closed) this.fail('connection_failed'); });
      await this.waitApi(Math.min(deadline, Date.now() + 5000));
      if (this.closed) throw fault('stopped');
      this.server = createHttpServer((request, response) => {
        if (request.socket.remoteAddress === '127.0.0.1' && request.url === '/ptz/move' && this.ptz) {
          void this.ptz.request(request, response); return;
        }
        if (request.method !== 'GET' || request.url !== '/cam.ts' || request.socket.remoteAddress !== '127.0.0.1') { response.writeHead(404); response.end(); return; }
        if (!this.ready || this.closed || [...this.jobs].filter(job => !job.keeper).length >= this.maxClients) { response.writeHead(503); response.end(); return; }
        this.responses.add(response); response.once('close', () => this.responses.delete(response));
        try { this.mediaJob(response); } catch { response.writeHead(503); response.end(); }
      });
      this.server.on('clientError', (_error, socket) => socket.destroy());
      await new Promise((resolve, reject) => { this.server.once('error', () => reject(fault('port_in_use'))); this.server.listen(this.port, '127.0.0.1', resolve); });
      if (this.closed) throw fault('stopped');
      this.port = this.server.address().port;
      this.event({ success: true, event: 'progress', stage: 'waiting_video' });
      const ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
      this.bootTimer = setTimeout(() => this.fail('no_video'), Math.max(1, deadline - Date.now()));
      this.watchdog = setInterval(() => { if (this.ready && Date.now() - this.lastFrameAt >= this.mediaTimeoutMs) this.fail('no_video'); }, Math.min(1000, this.mediaTimeoutMs));
      this.mediaJob();
      const url = await ready; clearTimeout(this.bootTimer); return { sourceUrl: url, stop: () => this.stop(), fatal: this.fatal };
    } catch (error) {
      const reason = ['runtime_unavailable', 'runtime_closed', 'port_in_use', 'stopped', 'no_video', 'connection_failed'].includes(error?.reason) ? error.reason : 'backend_failed';
      await this.stop();
      if (this.server?.listening) await new Promise(resolve => { this.server.closeAllConnections?.(); this.server.close(() => resolve()); });
      if (this.directory) await fs.rm(this.directory, { recursive: true, force: true }).catch(() => {});
      throw fault(reason);
    }
  }
  stop() {
    if (this.stopping) return this.stopping;
    this.closed = true; this.ready = false; this.signal?.removeEventListener('abort', this.abort); clearTimeout(this.bootTimer); clearInterval(this.watchdog);
    this.ptz?.close(); this.ptz = undefined;
    this.rejectReady?.(this.failure || fault('stopped'));
    this.stopping = (async () => {
      for (const response of this.responses) response.destroy(); this.responses.clear();
      await Promise.allSettled([...this.jobs].map(job => this.closeJob(job)));
      await Promise.allSettled([...this.children].map(child => this.terminateProcess(child)));
      if (this.server) await new Promise(resolve => { this.server.closeAllConnections?.(); this.server.close(() => resolve()); });
      if (this.directory) await fs.rm(this.directory, { recursive: true, force: true }).catch(() => {});
      this.authorization = undefined; this.sourceUrl = undefined;
      if (!this.failure) this.resolveFatal();
    })();
    return this.stopping;
  }
}

export async function startLegacyMedia(options) { const adapter = new LegacyMediaAdapter(options); return adapter.start(); }
