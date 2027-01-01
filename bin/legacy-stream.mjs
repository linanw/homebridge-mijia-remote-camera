#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureLegacyBackend } from '../lib/legacy-assets.mjs';
import { startLegacyMedia } from '../lib/legacy-media.mjs';
import { legacyPtzExecutable } from '../lib/legacy-ptz.mjs';

const REASONS = new Set(['authentication_required', 'session_expired', 'camera_offline', 'camera_not_in_home',
  'unsupported_transport', 'legacy_lan_unavailable', 'legacy_backend_unavailable', 'invalid_request',
  'invalid_home_selection', 'invalid_home_response', 'missing_home_owner', 'invalid_device_response', 'device_pagination_incomplete',
  'home_request_failed', 'home_request_rejected', 'no_video', 'backend_failed', 'port_in_use', 'stopped']);
const fail = reason => Object.assign(new Error(REASONS.has(reason) ? reason : 'backend_failed'),
  { reason: REASONS.has(reason) ? reason : 'backend_failed' });
const emit = value => process.stdout.write(`${JSON.stringify(value)}\n`);

export function validateLegacyOptions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !['cn', 'ru', 'de', 'sg', 'us', 'i2'].includes(value.region)
    || !['storagePath', 'javaPath', 'jarPath', 'bridgePath', 'ffmpegPath'].every(key =>
      typeof value[key] === 'string' && path.isAbsolute(value[key]) && !/[\x00-\x1f\x7f]/.test(value[key]))
    || (value.accountStoragePath !== undefined && (typeof value.accountStoragePath !== 'string'
      || !path.isAbsolute(value.accountStoragePath) || /[\x00-\x1f\x7f]/.test(value.accountStoragePath)))
    || !['homeId', 'homeOwner', 'deviceId'].every(key => typeof value[key] === 'string' && /^[0-9]{1,30}$/.test(value[key]))
    || !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535
    || !Number.isInteger(value.quality) || value.quality < 0 || value.quality > 3) throw fail('invalid_request');
  return value;
}

export async function provisionLegacy(options, { signal, spawnProcess = spawn, timeoutMs = 30000 } = {}) {
  const args = ['-Xmx256m', `-Duser.home=${options.accountStoragePath ?? options.storagePath}`, '-cp', `${options.jarPath}${path.delimiter}${options.bridgePath}`,
    'mijia.bridge.LegacyProvision', options.region, options.homeId, options.homeOwner, options.deviceId];
  const env = { ...process.env };
  delete env.JAVA_TOOL_OPTIONS; delete env._JAVA_OPTIONS; delete env.JDK_JAVA_OPTIONS;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(fail('stopped')); return; }
    let child;
    try { child = spawnProcess(options.javaPath, args, { cwd: options.storagePath, env, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { reject(fail('backend_failed')); return; }
    let bytes = 0, settled = false, failure;
    const chunks = [];
    const kill = () => { try { child.kill('SIGKILL'); } catch {} };
    const finish = (error, value) => {
      if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      for (const chunk of chunks) chunk.fill(0);
      error ? reject(error) : resolve(value);
    };
    const abort = () => { failure = 'stopped'; kill(); };
    const timer = setTimeout(() => { failure = 'backend_failed'; kill(); }, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 16384) { failure = 'backend_failed'; kill(); return; }
      chunks.push(Buffer.from(chunk));
    });
    child.once('error', () => finish(fail('backend_failed')));
    child.once('close', code => {
      let output;
      try {
        if (failure) throw fail(failure);
        output = Buffer.concat(chunks, bytes);
        const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output));
        if (code !== 0 || result?.success !== true) throw fail(result?.reason);
        if (typeof result.sourceUrl !== 'string' || result.sourceUrl.length > 8192) throw fail('backend_failed');
        const url = new URL(result.sourceUrl);
        if (url.protocol !== 'xiaomi:' || url.username || url.password
          || url.searchParams.get('model') !== 'chuangmi.camera.xiaobai') throw fail('backend_failed');
        // Parent never exposes this private result through RPC or diagnostics.
        finish(null, result.sourceUrl);
      } catch (error) { finish(fail(error?.reason)); }
      finally { output?.fill(0); }
    });
  });
}

export async function runLegacyStream(input) {
  const options = validateLegacyOptions(input), controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  let media;
  const guard = async () => {
    if (controller.signal.aborted) throw fail('stopped');
    let selected;
    try { selected = JSON.parse(await readFile(path.join(options.storagePath, 'selection.json'), 'utf8')); }
    catch { throw fail('invalid_request'); }
    if (selected?.model !== 'chuangmi.camera.xiaobai'
      || !['homeId', 'homeOwner', 'deviceId', 'region'].every(key => selected[key] === options[key])) throw fail('stopped');
  };
  try {
    await guard(); emit({ success: true, event: 'progress', stage: 'device_lookup' });
    const sourceUrl = await provisionLegacy(options, { signal: controller.signal });
    await guard(); emit({ success: true, event: 'progress', stage: 'provisioning' });
    let go2rtcPath;
    try { go2rtcPath = await ensureLegacyBackend({ storagePath: options.accountStoragePath ?? options.storagePath, signal: controller.signal }); }
    catch { throw fail(controller.signal.aborted ? 'stopped' : 'legacy_backend_unavailable'); }
    await guard(); emit({ success: true, event: 'progress', stage: 'lan_connect' });
    const url = new URL(sourceUrl);
    url.searchParams.set('subtype', ['fhd', 'hd', 'sd', 'auto'][options.quality]);
    media = await startLegacyMedia({ ...options, go2rtcPath, sourceUrl: url.href, onEvent: emit, signal: controller.signal,
      ptzExecutable: await legacyPtzExecutable(), ptzGuard: guard });
    await media.fatal;
  } finally {
    controller.abort();
    await media?.stop();
    process.off('SIGTERM', stop); process.off('SIGINT', stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await runLegacyStream(JSON.parse(process.argv[2])); }
  catch (error) {
    const reason = REASONS.has(error?.reason) ? error.reason : 'backend_failed';
    if (reason !== 'stopped') emit({ success: false, reason });
    process.exitCode = reason === 'stopped' ? 0 : ['authentication_required', 'session_expired'].includes(reason) ? 2
      : reason === 'camera_offline' ? 4 : ['unsupported_transport', 'legacy_lan_unavailable'].includes(reason) ? 1
      : ['invalid_request', 'invalid_home_selection', 'invalid_home_response', 'missing_home_owner', 'invalid_device_response',
        'device_pagination_incomplete', 'camera_not_in_home', 'home_request_rejected'].includes(reason) ? 7
      : reason === 'port_in_use' ? 6 : 3;
  }
}
