import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { provisionLegacy, runLegacyStream } from '../bin/legacy-stream.mjs';

const options = { storagePath: '/private/storage', javaPath: '/private/java', jarPath: '/private/micam.jar',
  bridgePath: '/plugin/bridge.jar', ffmpegPath: '/private/ffmpeg', region: 'cn', homeId: '1', homeOwner: '2', deviceId: '3',
  port: 32000, quality: 1 };
const safeFailure = { reason: 'backend_failed', message: 'backend_failed' };
function fakeChild() {
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.killed = 0;
  child.kill = () => { child.killed++; process.nextTick(() => child.emit('close', null)); };
  return child;
}

test('legacy provisioning terminates a silent helper at its deadline', async () => {
  const child = fakeChild();
  await assert.rejects(provisionLegacy(options, { timeoutMs: 5, spawnProcess: () => child }), safeFailure);
  assert.equal(child.killed, 1);
});

test('legacy provisioning rejects excess output without forwarding any response text', async () => {
  const child = fakeChild();
  const pending = provisionLegacy(options, { spawnProcess: () => child });
  child.stdout.write(Buffer.alloc(16385, 'S'));
  await assert.rejects(pending, safeFailure);
  assert.equal(child.killed, 1);
});

test('malformed UTF8 and malformed JSON from provisioning have only allowlisted failures', async () => {
  for (const body of [Buffer.from([0xff, 0xfe]), Buffer.from('{"success":true,"PRIVATE_TOKEN":"synthetic",BROKEN')]) {
    const child = fakeChild();
    const pending = provisionLegacy(options, { spawnProcess: () => child });
    child.stdout.write(body); child.emit('close', 0);
    await assert.rejects(pending, safeFailure);
  }
});

test('spawn exceptions and emitted child errors cannot expose upstream text', async () => {
  await assert.rejects(provisionLegacy(options, { spawnProcess: () => { throw Error('PRIVATE_TOKEN'); } }), safeFailure);
  const child = fakeChild();
  const pending = provisionLegacy(options, { spawnProcess: () => child });
  child.emit('error', Error('PRIVATE_TOKEN'));
  await assert.rejects(pending, safeFailure);
});

test('an already aborted request never starts a Java helper', async () => {
  const controller = new AbortController(); controller.abort(); let calls = 0;
  await assert.rejects(provisionLegacy(options, { signal: controller.signal,
    spawnProcess: () => { calls++; throw Error('unexpected_spawn'); } }), { reason: 'stopped', message: 'stopped' });
  assert.equal(calls, 0);
});

test('changed selection is rejected before helper execution and signal handlers are removed', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mijia-legacy-guard-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baseline = { SIGTERM: process.listenerCount('SIGTERM'), SIGINT: process.listenerCount('SIGINT') };
  const own = { ...options, storagePath: directory };
  for (const selection of [
    { homeId: '1', homeOwner: '2', deviceId: 'other', region: 'cn', model: 'chuangmi.camera.xiaobai' },
    { homeId: '1', homeOwner: '2', deviceId: '3', region: 'cn', model: 'chuangmi.camera.061a01' },
    { homeId: '1', homeOwner: '2', deviceId: '3', region: 'sg', model: 'chuangmi.camera.xiaobai' },
  ]) {
    await writeFile(path.join(directory, 'selection.json'), JSON.stringify(selection));
    // Java/tool paths intentionally do not exist: the expected stopped error
    // proves the persisted selection check happened before helper execution.
    await assert.rejects(runLegacyStream(own), { reason: 'stopped', message: 'stopped' });
    assert.equal(process.listenerCount('SIGTERM'), baseline.SIGTERM);
    assert.equal(process.listenerCount('SIGINT'), baseline.SIGINT);
  }
});
