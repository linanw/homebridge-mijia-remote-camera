import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';
import { acquireRuntimeLock } from './process-lock.mjs';

export const LEGACY_BACKEND = Object.freeze({
  version: '1.9.15',
  filename: 'go2rtc_linux_amd64',
  url: 'https://github.com/AlexxIT/go2rtc/releases/download/v1.9.15/go2rtc_linux_amd64',
  bytes: 6307828,
  sha256: '20b46c6910734cb05ecefb234066f36868ff19b42ba1418a7a32e13a3e035712',
});

export const LEGACY_ARM64_BACKEND = Object.freeze({
  version: '1.9.15',
  filename: 'go2rtc_linux_arm64',
  url: 'https://github.com/AlexxIT/go2rtc/releases/download/v1.9.15/go2rtc_linux_arm64',
  bytes: 5116108,
  sha256: 'af416f22b21a24ab83b8d78642190b4932ae695b4e386853f11d1b0319781763',
});

function legacyBackend(platform, arch) {
  if (platform === 'linux') {
    if (arch === 'x64') return LEGACY_BACKEND;
    if (arch === 'arm64') return LEGACY_ARM64_BACKEND;
  }
  throw fail('legacy_backend_unsupported');
}

const LICENSE_TEXT = `MIT License

Copyright (c) 2022 Alexey Khit

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

const TIMEOUT_MS = 45000;
const DOWNLOAD_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com',
  'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);
const pending = new Map();
const fail = reason => Object.assign(new Error(reason), { reason });
const reasons = new Set(['invalid_request', 'storage_failed', 'runtime_in_use',
  'legacy_backend_unsupported', 'legacy_backend_invalid', 'legacy_backend_download_failed',
  'legacy_backend_download_timeout', 'stopped']);

const abortError = signal => fail(signal?.reason?.reason === 'legacy_backend_download_timeout'
  ? 'legacy_backend_download_timeout' : 'stopped');
function checkAbort(signal) { if (signal?.aborted) throw abortError(signal); }

async function ordinaryDirectories(path) {
  let current = parse(path).root;
  for (const part of path.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    try { await fs.mkdir(current, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const info = await fs.lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw fail('legacy_backend_invalid');
  }
  if (await fs.realpath(path) !== path) throw fail('legacy_backend_invalid');
}

async function privateDirectory(path, owner) {
  await ordinaryDirectories(path);
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (process.getuid?.() === 0) await handle.chown(owner.uid, owner.gid);
    await handle.chmod(0o700);
  } finally { await handle.close(); }
}

async function verifiedFile(path, manifest, owner, signal) {
  let handle;
  try {
    handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== manifest.bytes) throw fail('legacy_backend_invalid');
    const hash = createHash('sha256');
    for await (const bytes of handle.createReadStream({ autoClose: false })) {
      checkAbort(signal);
      hash.update(bytes);
    }
    if (hash.digest('hex') !== manifest.sha256) throw fail('legacy_backend_invalid');
    if (process.getuid?.() === 0) await handle.chown(owner.uid, owner.gid);
    await handle.chmod(0o700);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    if (error.reason) throw error;
    throw fail(error.code === 'ELOOP' ? 'legacy_backend_invalid' : 'storage_failed');
  } finally { await handle?.close().catch(() => {}); }
}

function abortable(value, signal) {
  const work = Promise.resolve(value);
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise((resolve, reject) => {
    const aborted = () => reject(abortError(signal));
    signal.addEventListener('abort', aborted, { once: true });
    work.then(result => {
      signal.removeEventListener('abort', aborted);
      resolve(result);
    }, error => {
      signal.removeEventListener('abort', aborted);
      reject(error);
    });
  });
}

async function download(stage, manifest, owner, fetchImpl, timeoutMs, signal) {
  const controller = new AbortController();
  const stopped = () => controller.abort(fail('stopped'));
  signal?.addEventListener('abort', stopped, { once: true });
  const timer = setTimeout(() => controller.abort(fail('legacy_backend_download_timeout')), timeoutMs);
  let handle, reader;
  try {
    checkAbort(signal);
    let url = new URL(manifest.url), response;
    for (let redirects = 0; ; redirects++) {
      response = await abortable(fetchImpl(url.href, { redirect: 'manual', signal: controller.signal }), controller.signal);
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers?.get('location');
      await abortable(response.body?.cancel(), controller.signal);
      if (!location || redirects >= 4) throw fail('legacy_backend_download_failed');
      url = new URL(location, url);
      if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
        || !DOWNLOAD_HOSTS.has(url.hostname)) throw fail('legacy_backend_download_failed');
    }
    if (response.status !== 200 || typeof response.body?.getReader !== 'function') throw fail('legacy_backend_download_failed');
    const length = response.headers?.get('content-length');
    if (length !== null && length !== undefined && (!/^\d+$/.test(length) || Number(length) !== manifest.bytes)) {
      throw fail('legacy_backend_invalid');
    }
    reader = response.body.getReader();
    handle = await fs.open(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const hash = createHash('sha256');
    let count = 0;
    while (true) {
      const { done, value } = await abortable(reader.read(), controller.signal);
      if (done) break;
      if (!(value instanceof Uint8Array)) throw fail('legacy_backend_invalid');
      count += value.byteLength;
      if (count > manifest.bytes) throw fail('legacy_backend_invalid');
      hash.update(value);
      await handle.writeFile(value);
    }
    if (count !== manifest.bytes || hash.digest('hex') !== manifest.sha256) throw fail('legacy_backend_invalid');
    if (process.getuid?.() === 0) await handle.chown(owner.uid, owner.gid);
    await handle.chmod(0o700);
    await handle.sync();
  } catch (error) {
    throw error.reason ? error : controller.signal.aborted
      ? abortError(controller.signal) : fail('legacy_backend_download_failed');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stopped);
    controller.abort();
    reader?.cancel().catch(() => {});
    await handle?.close().catch(() => {});
  }
}

async function retainLicense(directory, owner, signal) {
  checkAbort(signal);
  const path = join(directory, 'LICENSE');
  const stage = join(directory, `.license-${randomUUID()}`);
  let handle, writer;
  try {
    try { handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      writer = await fs.open(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      if (process.getuid?.() === 0) await writer.chown(owner.uid, owner.gid);
      await writer.writeFile(LICENSE_TEXT);
      await writer.sync();
      await writer.close();
      writer = undefined;
      checkAbort(signal);
      try { await fs.link(stage, path); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      await fs.unlink(stage);
      handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    }
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== Buffer.byteLength(LICENSE_TEXT)
      || await handle.readFile('utf8') !== LICENSE_TEXT) throw fail('legacy_backend_invalid');
    if (process.getuid?.() === 0) await handle.chown(owner.uid, owner.gid);
    await handle.chmod(0o600);
  } catch (error) {
    throw error.reason ? error : fail(error.code === 'ELOOP' ? 'legacy_backend_invalid' : 'storage_failed');
  } finally {
    await writer?.close().catch(() => {});
    await handle?.close().catch(() => {});
    await fs.unlink(stage).catch(() => {});
  }
}

async function install(storagePath, backend, hooks, signal) {
  // Test hooks are injected by unit tests only. Runtime configuration never selects a URL or digest.
  const manifest = { url: backend.url, bytes: hooks?.bytes ?? backend.bytes, sha256: hooks?.sha256 ?? backend.sha256 };
  if (!Number.isSafeInteger(manifest.bytes) || manifest.bytes < 1 || manifest.bytes > backend.bytes
    || !/^[a-f0-9]{64}$/.test(manifest.sha256)) throw fail('invalid_request');
  const timeoutMs = hooks?.timeoutMs ?? TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TIMEOUT_MS) throw fail('invalid_request');
  checkAbort(signal);
  await ordinaryDirectories(storagePath);
  const owner = await fs.lstat(storagePath);
  await privateDirectory(storagePath, owner);
  const parent = join(storagePath, 'legacy');
  await privateDirectory(parent, owner);
  const directory = join(parent, `backend-${backend.version}`);
  await privateDirectory(directory, owner);
  // Separate inode from the running camera's storage lock; never reacquire its runtime owner.
  const lock = await acquireRuntimeLock(directory);
  const target = join(directory, backend.filename);
  const stage = join(directory, `.download-${randomUUID()}`);
  try {
    checkAbort(signal);
    if (await verifiedFile(target, manifest, owner, signal)) {
      await retainLicense(directory, owner, signal);
      checkAbort(signal);
      return target;
    }
    await download(stage, manifest, owner, hooks?.fetchImpl ?? globalThis.fetch, timeoutMs, signal);
    await ordinaryDirectories(directory);
    await retainLicense(directory, owner, signal);
    checkAbort(signal);
    // Atomic, no-clobber publication; a manual copy or link appearing during download stays intact.
    try { await fs.link(stage, target); }
    catch (error) { if (error.code === 'EEXIST') throw fail('legacy_backend_invalid'); throw error; }
    await fs.unlink(stage);
    if (!await verifiedFile(target, manifest, owner, signal)) throw fail('legacy_backend_invalid');
    checkAbort(signal);
    return target;
  } finally {
    await fs.unlink(stage).catch(() => {});
    await lock.release();
  }
}

/** Lazily obtains the pinned upstream Linux executable for the running CPU, or verifies a manually staged copy. */
export async function ensureLegacyBackend({ storagePath, signal, testHooks } = {}) {
  if (typeof storagePath !== 'string' || !isAbsolute(storagePath) || storagePath.length > 4096
    || /[\x00-\x1f\x7f]/.test(storagePath)) throw fail('invalid_request');
  const requested = resolve(storagePath);
  if (requested === parse(requested).root || signal && (typeof signal.aborted !== 'boolean'
    || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) throw fail('invalid_request');
  checkAbort(signal);
  const backend = legacyBackend(testHooks?.platform ?? process.platform, testHooks?.arch ?? process.arch);
  let storage;
  try {
    // Homebridge supplies this trusted root; Docker may expose it through a storage alias.
    await fs.mkdir(requested, { recursive: true, mode: 0o700 });
    storage = await fs.realpath(requested);
    if (storage === parse(storage).root) throw fail('invalid_request');
    if (!(await fs.lstat(storage)).isDirectory()) throw fail('storage_failed');
  } catch (error) { throw fail(error.reason === 'invalid_request' ? 'invalid_request' : 'storage_failed'); }
  checkAbort(signal);
  let job = pending.get(storage);
  while (job?.controller.signal.aborted) {
    await abortable(job.promise.catch(() => {}), signal);
    job = pending.get(storage);
  }
  if (!job) {
    job = { controller: new AbortController(), waiters: 0, settled: false };
    job.promise = install(storage, backend, testHooks, job.controller.signal).catch(error => {
      throw fail(reasons.has(error.reason) ? error.reason : 'storage_failed');
    });
    pending.set(storage, job);
    const owned = job;
    job.promise.finally(() => {
      owned.settled = true;
      if (pending.get(storage) === owned) pending.delete(storage);
    }).catch(() => {});
  }
  job.waiters++;
  try { return await abortable(job.promise, signal); }
  finally {
    job.waiters--;
    if (!job.waiters && !job.settled) job.controller.abort(fail('stopped'));
  }
}
