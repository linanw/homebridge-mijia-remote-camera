import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { access, constants } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { validPtzDirection } from './ptz-control.mjs';

function reply(response, status, body) {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
  response.end(JSON.stringify(body));
}

export async function legacyPtzExecutable() {
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) return undefined;
  const executable = fileURLToPath(new URL(`../bin/xiaobai-step-linux-${process.arch}`, import.meta.url));
  try { await access(executable, constants.X_OK); return executable; }
  catch { return undefined; }
}

function authenticated(value, expected) {
  return typeof value === 'string' && value.length === expected.length && /^Bearer [a-f0-9]{64}$/.test(value)
    && timingSafeEqual(Buffer.from(value), expected);
}

function legacySession(executable, source, spawnProcess) {
  const child = spawnProcess(executable, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  let settle, buffer = '', closed, idle;
  function close(force) {
    if (closed) return;
    closed = true; clearTimeout(idle);
    settle?.(false);
    if (force) child.kill('SIGKILL'); else child.stdin.end();
  }
  child.once('error', () => close(true));
  child.once('close', () => close(false));
  child.stdin.on('error', () => close(true));
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('ascii');
    if (buffer.length > 8192) { close(true); return; }
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (line === 'XIAOBAI_PTZ_ACCEPTED') settle?.(true);
      if (line === 'XIAOBAI_PTZ_REJECTED') close(false);
    }
  });
  child.stdin.write(source + '\n');
  return {
    get closed() { return Boolean(closed); },
    close: () => close(Boolean(settle)),
    move(direction, signal) {
      clearTimeout(idle);
      if (closed || signal.aborted) return Promise.resolve(false);
      return new Promise(resolve => {
        const cancel = () => close(true);
        settle = accepted => {
          settle = undefined; signal.removeEventListener('abort', cancel);
          if (accepted) idle = setTimeout(() => close(false), 30000);
          resolve(accepted);
        };
        signal.addEventListener('abort', cancel, { once: true });
        child.stdin.write(direction + '\n');
      });
    },
  };
}

export function createLegacyPtz({ executable, source, guard, ready, spawnProcess = spawn }) {
  const token = randomBytes(32).toString('hex'), expected = Buffer.from('Bearer ' + token);
  let pending, camera, lastMove = -Infinity, closed = false;
  return {
    token,
    close() { closed = true; pending?.abort(); camera?.close(); },
    async request(request, response) {
      if (request.method !== 'POST' || !authenticated(request.headers.authorization, expected)) {
        return reply(response, 404, { reason: 'ptz_unavailable' });
      }
      if (closed || !ready()) return reply(response, 503, { reason: 'ptz_unavailable' });
      if (pending || performance.now() - lastMove < 1800) return reply(response, 429, { reason: 'ptz_busy' });
      const length = Number(request.headers['content-length']);
      if (request.headers['content-type'] !== 'application/json' || !Number.isInteger(length) || length < 2 || length > 128) {
        return reply(response, 400, { reason: 'invalid_request' });
      }
      const controller = new AbortController();
      pending = controller;
      const cancel = () => controller.abort();
      response.once('close', cancel);
      const timer = setTimeout(() => { cancel(); reply(response, 503, { reason: 'ptz_timeout' }); }, 4050);
      try {
        let body = '';
        for await (const chunk of request) {
          body += chunk.toString('utf8');
          if (body.length > 128) return reply(response, 400, { reason: 'invalid_request' });
        }
        let payload;
        try { payload = JSON.parse(body); } catch { /* Report invalid input below. */ }
        const direction = payload?.direction;
        if (!payload || Object.keys(payload).length !== 1 || !validPtzDirection(direction)) {
          return reply(response, 400, { reason: 'invalid_request' });
        }
        await guard();
        if (closed || controller.signal.aborted) return;
        if (!ready()) return reply(response, 503, { reason: 'ptz_unavailable' });
        lastMove = performance.now();
        if (!camera || camera.closed) camera = legacySession(executable, source, spawnProcess);
        const accepted = await camera.move(direction, controller.signal);
        if (!closed && !controller.signal.aborted) {
          if (accepted) reply(response, 200, { accepted: true, direction, movement: 'step' });
          else reply(response, 503, { reason: 'ptz_rejected' });
        }
      } catch {
        if (!controller.signal.aborted) reply(response, 503, { reason: 'ptz_unavailable' });
      } finally {
        clearTimeout(timer); response.off('close', cancel); pending = undefined;
      }
    },
  };
}
