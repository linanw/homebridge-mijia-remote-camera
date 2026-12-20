import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RuntimeManager } from '../lib/runtime.mjs';
import { createRuntime } from '../lib/runtime-factory.mjs';
import { provisionLegacy, validateLegacyOptions, runLegacyStream } from '../bin/legacy-stream.mjs';

const selected = { homeId: '101', homeOwner: '202', deviceId: '303', name: 'Camera', model: 'chuangmi.camera.061a01', region: 'cn' };
const credentials = { userId: '202', ssecurity: 'SYNTHETIC_SECURITY', serviceToken: 'SYNTHETIC_TOKEN', region: 'cn' };
const assets = { javaPath: '/synthetic/java', jarPath: '/synthetic/micam.jar', ffmpegPath: '/synthetic/ffmpeg' };
class Child extends EventEmitter {
  constructor() { super(); this.stdout = new PassThrough(); this.pid = 987654; this.exitCode = null; this.signalCode = null; }
  json(value) { this.stdout.write(JSON.stringify(value) + '\n'); }
  close() { if (this.exitCode !== null) return; this.exitCode = 0; this.emit('close', 0); }
}
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mijia-companion-'));
  await fs.mkdir(path.join(root, '.micam'));
  await fs.writeFile(path.join(root, '.micam/credentials.json'), JSON.stringify(credentials));
  const runtimes = [];
  t.after(async () => {
    await Promise.all(runtimes.map(runtime => runtime.close()));
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, runtimes, manager(storagePath, extra = {}) {
    const calls = [];
    const runtime = new RuntimeManager({ storagePath, accountStoragePath: root, ...assets, bridgePath: '/synthetic/bridge.jar',
      metadataSyncEnabled: false, choosePort: async () => 32188,
      spawn: (command, args, options) => {
        const child = new Child(); calls.push({ command, args, options, child });
        process.nextTick(() => child.json({ success: true, event: 'ready', videoReceived: true, codec: 'H264', port: 32188 }));
        return child;
      }, terminateProcess: async child => child?.close(), ...extra });
    runtimes.push(runtime);
    return { runtime, calls };
  } };
}

test('parallel camera transports share one account and retain independent locks and selections', async t => {
  const f = await fixture(t);
  const primary = f.manager(f.root).runtime;
  const companionPath = path.join(f.root, 'cameras', 'second');
  const companion = f.manager(companionPath).runtime;
  await Promise.all([primary.open(), companion.open()]);
  await primary.select(selected);
  await companion.select({ ...selected, deviceId: '304', model: 'chuangmi.camera.xiaobai' });
  assert.equal(primary.credentialsFile, companion.credentialsFile);
  assert.equal(primary.accountStoragePath, f.root);
  assert.equal(companion.accountStoragePath, f.root);
  assert.notEqual(primary.lockFile, companion.lockFile);
  assert.equal(primary.selected().deviceId, '303');
  assert.equal(companion.selected().deviceId, '304');
  assert.equal(primary.status().authenticated, true);
  assert.equal(companion.status().authenticated, true);
  await assert.rejects(fs.lstat(path.join(companionPath, '.micam')), { code: 'ENOENT' });
  // Atomic account replacement is visible immediately; there is no stale copy or symlink.
  const replacement = path.join(f.root, '.micam/new-credentials.json');
  await fs.writeFile(replacement, JSON.stringify({ ...credentials, serviceToken: '' }));
  await fs.rename(replacement, primary.credentialsFile);
  assert.equal(primary.status().authenticated, false);
  assert.equal(companion.status().authenticated, false);
});

test('CS2 and legacy children read the canonical account while keeping camera-local working directories', async t => {
  const f = await fixture(t);
  for (const model of ['chuangmi.camera.061a01', 'chuangmi.camera.xiaobai']) {
    const storagePath = path.join(f.root, 'cameras', model);
    const { runtime, calls } = f.manager(storagePath);
    await runtime.select({ ...selected, model });
    await runtime.start();
    assert.equal(calls[0].options.cwd, storagePath);
    if (model === 'chuangmi.camera.xiaobai') {
      const options = JSON.parse(calls[0].args[1]);
      assert.equal(options.accountStoragePath, f.root);
      assert.equal(options.storagePath, storagePath);
    } else {
      assert.ok(calls[0].args.includes(`-Duser.home=${f.root}`));
      assert.ok(!calls[0].args.includes(`-Duser.home=${storagePath}`));
    }
    assert.doesNotMatch(JSON.stringify(calls[0].args), /SYNTHETIC_TOKEN|SYNTHETIC_SECURITY/);
  }
});

test('companion factory resolves shared assets without opening another admin socket or authorization owner', async t => {
  const f = await fixture(t);
  const storagePath = path.join(f.root, 'cameras', 'factory');
  let requested;
  const runtime = await createRuntime({ storagePath, accountStoragePath: f.root, services: false, config: { metadataSync: false } }, {
    resolveAssets: async options => { requested = options; return assets; },
  });
  f.runtimes.push(runtime);
  assert.equal(requested.storagePath, f.root);
  assert.equal(runtime.credentialsFile, path.join(f.root, '.micam/credentials.json'));
  assert.equal(runtime.cloudControl.credentialsFile, runtime.credentialsFile);
  assert.equal(runtime.storagePath, storagePath);
  assert.equal(runtime.metadataSync.running, false);
  assert.deepEqual((await fs.readdir(storagePath)).sort(), ['runtime-owner.json']);
  assert.equal(runtime.status().authenticated, true);
});

test('legacy provisioning uses the account home and the child selection guard stays camera-local', async t => {
  const f = await fixture(t);
  const storagePath = path.join(f.root, 'cameras', 'legacy');
  await fs.mkdir(storagePath, { recursive: true });
  const options = { storagePath, accountStoragePath: f.root, ...assets, bridgePath: '/synthetic/bridge.jar',
    region: 'cn', homeId: '101', homeOwner: '202', deviceId: '304', port: 32000, quality: 1 };
  assert.equal(validateLegacyOptions(options), options);
  let observed;
  const sourceUrl = 'xiaomi://192.168.1.2?model=chuangmi.camera.xiaobai&uid=SYNTHETIC&password=SYNTHETIC';
  assert.equal(await provisionLegacy(options, { spawnProcess: (command, args, config) => {
    observed = { command, args, config };
    const child = new Child();
    process.nextTick(() => { child.json({ success: true, sourceUrl }); child.close(); });
    return child;
  } }), sourceUrl);
  assert.ok(observed.args.includes(`-Duser.home=${f.root}`));
  assert.equal(observed.config.cwd, storagePath);
  // The primary selection deliberately matches the companion, but its own file does not.
  await fs.writeFile(path.join(f.root, 'selection.json'), JSON.stringify({ ...selected, deviceId: '304', model: 'chuangmi.camera.xiaobai' }));
  await fs.writeFile(path.join(storagePath, 'selection.json'), JSON.stringify({ ...selected, deviceId: '305', model: 'chuangmi.camera.xiaobai' }));
  await assert.rejects(runLegacyStream(options), { reason: 'stopped' });
  for (const accountStoragePath of ['', 'relative', null, 42, '/bad\npath'])
    assert.throws(() => validateLegacyOptions({ ...options, accountStoragePath }), { reason: 'invalid_request' });
});

test('omitting the account root keeps the original single-camera paths and argument shape', async t => {
  const f = await fixture(t);
  const runtime = new RuntimeManager({ storagePath: f.root, ...assets, bridgePath: '/synthetic/bridge.jar' });
  f.runtimes.push(runtime);
  assert.equal(runtime.accountStoragePath, runtime.storagePath);
  assert.equal(runtime.credentialsFile, path.join(f.root, '.micam/credentials.json'));
  assert.ok(runtime._javaArgs('stream', []).includes(`-Duser.home=${f.root}`));
});
