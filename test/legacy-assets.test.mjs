import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { ensureLegacyBackend, LEGACY_BACKEND, LEGACY_ARM64_BACKEND } from '../lib/legacy-assets.mjs';
import { acquireRuntimeLock } from '../lib/process-lock.mjs';

const binary = Buffer.from('#!/bin/sh\nexit 0\n');
const sha256 = value => createHash('sha256').update(value).digest('hex');
async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), 'mijia-legacy-assets-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const storagePath = join(root, 'storage');
  const directory = join(storagePath, 'legacy', 'backend-1.9.15');
  const backend = overrides.arch === 'arm64' ? LEGACY_ARM64_BACKEND : LEGACY_BACKEND;
  const target = join(directory, backend.filename);
  let requests = 0;
  const testHooks = { platform: 'linux', arch: 'x64', bytes: binary.length, sha256: sha256(binary), fetchImpl: async (url, options) => {
    requests++;
    assert.equal(url, backend.url);
    assert.equal(options.redirect, 'manual');
    assert.ok(options.signal instanceof AbortSignal);
    return new Response(binary, { headers: { 'content-length': String(binary.length) } });
  }, ...overrides };
  return { root, storagePath, directory, target, testHooks,
    ensure: () => ensureLegacyBackend({ storagePath, testHooks }), get requests() { return requests; } };
}

test('pinned download is cached privately, executable, and rehashed before reuse', async t => {
  const value = await fixture(t);
  assert.equal(await value.ensure(), value.target);
  assert.equal(value.requests, 1);
  assert.deepEqual(await fs.readFile(value.target), binary);
  for (const path of [value.storagePath, join(value.storagePath, 'legacy'), value.directory, value.target]) {
    assert.equal((await fs.stat(path)).mode & 0o777, 0o700);
  }
  assert.deepEqual(await fs.readdir(value.directory), ['LICENSE', LEGACY_BACKEND.filename]);
  const license = await fs.readFile(join(value.directory, 'LICENSE'), 'utf8');
  assert.match(license, /Copyright \(c\) 2022 Alexey Khit/);
  assert.match(license, /Permission is hereby granted/);
  assert.equal((await fs.stat(join(value.directory, 'LICENSE'))).mode & 0o777, 0o600);
  assert.equal(await value.ensure(), value.target);
  assert.equal(value.requests, 1);
  await fs.writeFile(value.target, Buffer.alloc(binary.length, 0x61));
  await assert.rejects(value.ensure(), { reason: 'legacy_backend_invalid' });
  assert.equal(value.requests, 1);
});


test('ARM64 selects the official pinned architecture-specific asset and cache filename', async t => {
  const value = await fixture(t, { arch: 'arm64' });
  assert.equal(await value.ensure(), value.target);
  assert.equal(value.target, join(value.directory, 'go2rtc_linux_arm64'));
  assert.deepEqual(await fs.readdir(value.directory), ['LICENSE', LEGACY_ARM64_BACKEND.filename]);
  assert.equal(await value.ensure(), value.target);
  assert.equal(value.requests, 1);
  await fs.writeFile(value.target, Buffer.alloc(binary.length, 0x61));
  await assert.rejects(value.ensure(), { reason: 'legacy_backend_invalid' });
  assert.equal(value.requests, 1);
});

test('a manually staged backend follows the identical size/hash verification path', async t => {
  const value = await fixture(t);
  await fs.mkdir(value.directory, { recursive: true });
  await fs.writeFile(value.target, binary, { mode: 0o644 });
  assert.equal(await value.ensure(), value.target);
  assert.equal(value.requests, 0);
  assert.equal((await fs.stat(value.target)).mode & 0o777, 0o700);
});

test('concurrent requests share one verified installation without taking the active camera lock', async t => {
  const value = await fixture(t);
  await fs.mkdir(value.storagePath);
  const active = await acquireRuntimeLock(value.storagePath);
  t.after(() => active.release());
  const before = await fs.readFile(join(value.storagePath, 'runtime-owner.json'), 'utf8');
  const paths = await Promise.all(Array.from({ length: 12 }, () => value.ensure()));
  assert.ok(paths.every(path => path === value.target));
  assert.equal(value.requests, 1);
  assert.equal(await fs.readFile(join(value.storagePath, 'runtime-owner.json'), 'utf8'), before);
});

test('another asset owner blocks publication and its ownership file is preserved', async t => {
  const value = await fixture(t);
  await fs.mkdir(value.directory, { recursive: true });
  const active = await acquireRuntimeLock(value.directory);
  t.after(() => active.release());
  const owner = await fs.readFile(join(value.directory, 'runtime-owner.json'), 'utf8');
  await assert.rejects(value.ensure(), { reason: 'runtime_in_use' });
  assert.equal(value.requests, 0);
  assert.equal(await fs.readFile(join(value.directory, 'runtime-owner.json'), 'utf8'), owner);
});

test('trusted storage aliases share one canonical cache', async t => {
  const value = await fixture(t);
  await fs.mkdir(value.storagePath);
  const alias = join(value.root, 'alias');
  await fs.symlink(value.storagePath, alias, 'dir');
  assert.equal(await ensureLegacyBackend({ storagePath: alias, testHooks: value.testHooks }), value.target);
  assert.equal(await value.ensure(), value.target);
  assert.equal(value.requests, 1);
  const rootAlias = join(value.root, 'root-alias');
  await fs.symlink('/', rootAlias, 'dir');
  await assert.rejects(ensureLegacyBackend({ storagePath: rootAlias, testHooks: value.testHooks }), { reason: 'invalid_request' });
  assert.equal(value.requests, 1);
});

test('an aborted reader rejection is consumed and cannot escape as an unhandled rejection', async t => {
  const controller = new AbortController();
  const value = await fixture(t, { fetchImpl: async () => ({ status: 200, headers: new Headers(), body: {
    getReader: () => ({ read() {
      controller.abort();
      return Promise.reject(new Error('synthetic aborted read'));
    }, cancel: async () => {} }),
  } }) });
  await assert.rejects(ensureLegacyBackend({ storagePath: value.storagePath, testHooks: value.testHooks,
    signal: controller.signal }), { reason: 'stopped' });
  value.testHooks.fetchImpl = async () => new Response(binary);
  assert.equal(await value.ensure(), value.target);
  await new Promise(resolve => setImmediate(resolve));
});

test('linked descendants, backend entries and hard links cannot redirect writes or chmod', async t => {
  for (const kind of ['legacy', 'backend', 'file', 'hardlink']) {
    await t.test(kind, async t => {
      const value = await fixture(t);
      const outside = join(value.root, 'outside');
      await fs.mkdir(outside, { mode: 0o755 });
      const external = join(outside, 'binary');
      await fs.writeFile(external, binary, { mode: 0o644 });
      await fs.chmod(external, 0o644);
      if (kind === 'legacy') {
        await fs.mkdir(value.storagePath);
        await fs.symlink(outside, join(value.storagePath, 'legacy'), 'dir');
      } else if (kind === 'backend') {
        await fs.mkdir(join(value.storagePath, 'legacy'), { recursive: true });
        await fs.symlink(outside, value.directory, 'dir');
      } else {
        await fs.mkdir(value.directory, { recursive: true });
        if (kind === 'file') await fs.symlink(external, value.target);
        else await fs.link(external, value.target);
      }
      await assert.rejects(value.ensure(), { reason: 'legacy_backend_invalid' });
      assert.equal(value.requests, 0);
      assert.equal((await fs.stat(external)).mode & 0o777, 0o644);
      assert.deepEqual(await fs.readdir(outside), ['binary']);
    });
  }
});

test('unsupported systems and invalid storage paths fail before download', async t => {
  const value = await fixture(t, { platform: 'darwin' });
  await assert.rejects(value.ensure(), { reason: 'legacy_backend_unsupported' });
  await assert.rejects(fs.stat(value.storagePath), { code: 'ENOENT' });
  for (const storagePath of [undefined, '', '/', '/tmp/..', 'relative', '/tmp/bad\npath']) {
    await assert.rejects(ensureLegacyBackend({ storagePath }), { reason: 'invalid_request' });
  }
  assert.equal(value.requests, 0);
});

test('truncation, oversized bodies, wrong hashes, invalid lengths and HTTP errors leave no executable', async t => {
  const cases = [
    ['short', () => new Response(binary.subarray(1)), 'legacy_backend_invalid'],
    ['large', () => new Response(Buffer.concat([binary, binary])), 'legacy_backend_invalid'],
    ['hash', () => new Response(Buffer.alloc(binary.length)), 'legacy_backend_invalid'],
    ['length', () => new Response(binary, { headers: { 'content-length': '999' } }), 'legacy_backend_invalid'],
    ['http', () => new Response('private upstream details', { status: 503 }), 'legacy_backend_download_failed'],
    ['network', () => { throw new Error('https://private.invalid/secret password'); }, 'legacy_backend_download_failed'],
  ];
  for (const [name, reply, reason] of cases) {
    await t.test(name, async t => {
      const value = await fixture(t, { fetchImpl: async () => reply() });
      await assert.rejects(value.ensure(), error => {
        assert.equal(error.reason, reason);
        assert.equal(error.message, reason);
        return true;
      });
      assert.deepEqual(await fs.readdir(value.directory), []);
    });
  }
});

test('both a stalled fetch and a stalled response body have a bounded timeout and clean retry', async t => {
  for (const kind of ['fetch', 'body']) {
    await t.test(kind, async t => {
      const value = await fixture(t, { timeoutMs: 20, fetchImpl: async () => kind === 'fetch'
        ? new Promise(() => {}) : new Response(new ReadableStream({ start() {} })) });
      await assert.rejects(value.ensure(), { reason: 'legacy_backend_download_timeout' });
      assert.deepEqual(await fs.readdir(value.directory), []);
      value.testHooks.fetchImpl = async () => new Response(binary);
      assert.equal(await value.ensure(), value.target);
    });
  }
});

test('only HTTPS release hosts can receive redirects and the redirect count is bounded', async t => {
  const value = await fixture(t);
  const seen = [];
  value.testHooks.fetchImpl = async url => {
    seen.push(url);
    return seen.length === 1
      ? new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/github-production-release-asset/test' } })
      : new Response(binary);
  };
  assert.equal(await value.ensure(), value.target);
  assert.equal(seen.length, 2);
  for (const location of ['http://release-assets.githubusercontent.com/file', 'https://untrusted.invalid/file',
    'https://github.com:8443/file', 'https://user:pass@github.com/file', 'https://github.com/file#fragment']) {
    const rejected = await fixture(t, { fetchImpl: async () => new Response(null, { status: 302, headers: { location } }) });
    await assert.rejects(rejected.ensure(), { reason: 'legacy_backend_download_failed' });
    assert.deepEqual(await fs.readdir(rejected.directory), []);
  }
  let attempts = 0;
  const looping = await fixture(t, { fetchImpl: async () => {
    attempts++;
    return new Response(null, { status: 302, headers: { location: LEGACY_BACKEND.url } });
  } });
  await assert.rejects(looping.ensure(), { reason: 'legacy_backend_download_failed' });
  assert.equal(attempts, 5);
});

test('an incomplete download is never published and a concurrently staged copy is not overwritten', async t => {
  const value = await fixture(t);
  let finish, started;
  const ready = new Promise(resolve => { started = resolve; });
  value.testHooks.fetchImpl = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(binary.subarray(0, 3));
      finish = () => { controller.enqueue(binary.subarray(3)); controller.close(); };
      started();
    },
  }));
  const request = value.ensure();
  await ready;
  await assert.rejects(fs.stat(value.target), { code: 'ENOENT' });
  await fs.writeFile(value.target, 'manual copy', { mode: 0o600 });
  finish();
  await assert.rejects(request, { reason: 'legacy_backend_invalid' });
  assert.equal(await fs.readFile(value.target, 'utf8'), 'manual copy');
  assert.deepEqual(await fs.readdir(value.directory), ['LICENSE', LEGACY_BACKEND.filename]);
});

test('cancelling the only caller aborts a stalled download and permits a clean retry', async t => {
  const value = await fixture(t);
  let started, fetchSignal;
  const ready = new Promise(resolve => { started = resolve; });
  value.testHooks.fetchImpl = async (url, options) => {
    fetchSignal = options.signal;
    started();
    return new Promise(() => {});
  };
  const controller = new AbortController();
  const work = ensureLegacyBackend({ storagePath: value.storagePath, testHooks: value.testHooks, signal: controller.signal });
  await ready;
  controller.abort(new Error('private cancellation detail'));
  await assert.rejects(work, { reason: 'stopped', message: 'stopped' });
  assert.equal(fetchSignal.aborted, true);
  value.testHooks.fetchImpl = async () => new Response(binary);
  assert.equal(await value.ensure(), value.target);
  assert.deepEqual(await fs.readdir(value.directory), ['LICENSE', LEGACY_BACKEND.filename]);
});

test('one cancelled waiter does not abort another caller sharing the download', async t => {
  const value = await fixture(t);
  let send, started, fetchSignal;
  const ready = new Promise(resolve => { started = resolve; });
  value.testHooks.fetchImpl = async (url, options) => {
    fetchSignal = options.signal;
    started();
    return new Response(new ReadableStream({ start(controller) {
      send = () => { controller.enqueue(binary); controller.close(); };
    } }));
  };
  const controller = new AbortController();
  const cancelled = ensureLegacyBackend({ storagePath: value.storagePath, testHooks: value.testHooks, signal: controller.signal });
  await ready;
  const survivorController = new AbortController();
  let registered;
  const joined = new Promise(resolve => { registered = resolve; });
  const add = survivorController.signal.addEventListener.bind(survivorController.signal);
  survivorController.signal.addEventListener = (...args) => {
    add(...args);
    if (args[0] === 'abort') registered();
  };
  const survivor = ensureLegacyBackend({ storagePath: value.storagePath, testHooks: value.testHooks,
    signal: survivorController.signal });
  await joined;
  controller.abort();
  await assert.rejects(cancelled, { reason: 'stopped' });
  assert.equal(fetchSignal.aborted, false);
  send();
  assert.equal(await survivor, value.target);
});

test('already cancelled requests do no work and cached license links are rejected', async t => {
  const value = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(ensureLegacyBackend({ storagePath: value.storagePath, signal: controller.signal }), { reason: 'stopped' });
  await assert.rejects(fs.stat(value.storagePath), { code: 'ENOENT' });
  await value.ensure();
  const outside = join(value.root, 'outside-license');
  await fs.writeFile(outside, await fs.readFile(join(value.directory, 'LICENSE')), { mode: 0o644 });
  await fs.chmod(outside, 0o644);
  await fs.unlink(join(value.directory, 'LICENSE'));
  await fs.symlink(outside, join(value.directory, 'LICENSE'));
  await assert.rejects(value.ensure(), { reason: 'legacy_backend_invalid' });
  assert.equal((await fs.stat(outside)).mode & 0o777, 0o644);
});
