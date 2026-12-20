import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MijiaRemoteCameraPlatform } from '../lib/platform.mjs';
import { attachServices } from '../lib/runtime-factory.mjs';
import { createRpcClient } from '../lib/rpc.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function fixture() {
  const api = new EventEmitter(); api.user = { storagePath: () => '/private/homebridge' };
  api.hap = { uuid: { generate: () => 'stable-uuid' }, Categories: { CAMERA: 17 },
    Service: { AccessoryInformation: 'info' }, Characteristic: {} };
  api.platformAccessory = class { getService() { return undefined; } configureController() {} };
  let published = 0;
  api.publishExternalAccessories = () => { published++; };
  const runtime = new EventEmitter();
  runtime.selected = () => ({ deviceId: '303', homeId: '101', homeOwner: '202' });
  runtime.start = async () => {}; runtime.stop = async () => {}; runtime.close = async () => {};
  const calls = { starts: 0, closes: 0 };
  const matter = { start: async () => { calls.starts++; }, close: async () => { calls.closes++; },
    status: () => ({ enabled: true, running: true, deviceType: 322 }),
    pairing: () => ({ manualPairingCode: '12345678901', qrPairingCode: 'MT:SYNTHETICCODE' }),
    openCommissioningWindow: async () => ({ enabled: true, commissioningWindowOpen: true }),
    closeCommissioningWindow: async () => ({ enabled: true, commissioningWindowOpen: false }) };
  const messages = []; const log = Object.fromEntries(['info','warn','error'].map(k => [k, s => messages.push(s)]));
  const platform = new MijiaRemoteCameraPlatform(log, { enableMatter: true, enableNightVision: false }, api, {
    runtimeFactory: async () => runtime, delegateFactory: () => ({ controller: {}, shutdown() {}, resume() {} }),
    matterServiceFactory: () => matter });
  return { platform, runtime, matter, calls, messages, published: () => published };
}

test('Matter failure preserves existing native HomeKit publication and sanitized logs', async () => {
  const f = fixture();
  f.matter.start = async () => { throw new Error('PRIVATE_SDP'); };
  await f.platform.launch(); await f.platform.matterStart;
  assert.equal(f.published(), 1);
  assert.equal(f.platform.accessory !== undefined, true);
  assert.doesNotMatch(JSON.stringify(f.messages), /PRIVATE/);
  assert.ok(f.messages.some(s => s.includes('Matter')));
  await f.platform.shutdown(); assert.equal(f.calls.closes, 1);
});

test('Matter lifecycle follows camera selection; private admin operations are separate from status', async () => {
  const f = fixture(); await f.platform.launch(); await f.platform.matterStart;
  assert.equal(f.calls.starts, 1);
  assert.equal(f.runtime.matterStatus().deviceType, 322);
  assert.equal((await f.runtime.matterPairing()).manualPairingCode, '12345678901');
  f.runtime.selected = () => ({ deviceId: '304', homeId: '101', homeOwner: '202' });
  await f.platform.refresh(); assert.equal(f.calls.closes, 1); assert.equal(f.published(), 1);
  await f.platform.shutdown();
});

test('private socket forwards Matter admin operations and status without merging pairing codes', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'mijia-matter-rpc-'));
  const f = fixture();
  f.runtime.status = () => ({ ready: true });
  f.runtime.pause = async () => {}; f.runtime.credentialsChanged = async () => {};
  const auth = { cancel: async () => {}, status: () => ({ state: 'idle' }) };
  await attachServices(f.runtime, auth, storage);
  await f.platform.launch(); await f.platform.matterStart;
  const client = createRpcClient(storage);
  try {
    const status = await client.request('status');
    assert.equal(status.matter.deviceType, 322);
    assert.doesNotMatch(JSON.stringify(status), /Pairing|12345678901|MT:/);
    assert.equal((await client.request('matter.pairing')).manualPairingCode, '12345678901');
    assert.equal((await client.request('matter.openWindow')).commissioningWindowOpen, true);
    assert.equal((await client.request('matter.closeWindow')).commissioningWindowOpen, false);
  } finally { await f.platform.shutdown(); await rm(storage, { recursive: true, force: true }); }
});

test('shutdown while selection is pending cannot publish or leave a Matter server behind', async () => {
  const f = fixture(); let select;
  f.runtime.selected = () => new Promise(resolve => { select = resolve; });
  const launch = f.platform.launch();
  await new Promise(resolve => setImmediate(resolve));
  await f.platform.shutdown();
  select({ deviceId: '303', homeId: '101', homeOwner: '202' });
  await launch;
  assert.equal(f.published(), 0); assert.equal(f.calls.starts, 0);
  assert.equal(f.platform.matter, undefined);
});

test('returning to the published camera restarts its closed Matter service', async () => {
  const f = fixture();
  await f.platform.launch(); await f.platform.matterStart;
  f.runtime.selected = () => ({ deviceId: '304', homeId: '101', homeOwner: '202' });
  await f.platform.refresh();
  f.runtime.selected = () => ({ deviceId: '303', homeId: '101', homeOwner: '202' });
  await f.platform.refresh(); await f.platform.matterStart;
  assert.equal(f.calls.starts, 2);
  assert.equal(f.published(), 1, 'the paired HomeKit accessory is reused');
  await f.platform.shutdown();
});

test('additional cameras have independent transports and retain the original Matter storage', async () => {
  const f = fixture(), options = [], runtimes = [], matterOptions = [];
  f.platform.config.additionalCameras = [{ deviceId: '404', homeId: '111', homeOwner: '222',
    model: 'chuangmi.camera.xiaobai', name: 'Second camera', region: 'cn', matterPort: 5541 }];
  f.platform.runtimeFactory = async value => {
    options.push(value);
    const r = new EventEmitter(); r.region = 'cn'; r.selection = { deviceId: '303', homeId: '101', homeOwner: '202' };
    r.selected = () => r.selection; r.select = async v => { r.selection = v; };
    r.start = async () => {}; r.stop = async () => {}; r.close = async () => { r.closed = true; };
    r.pause = async () => { r.paused = true; }; r.resume = async () => { r.paused = false; };
    r.credentialsChanged = async () => {}; r.status = () => ({ ready: true, videoReceived: true });
    runtimes.push(r); return r;
  };
  f.platform.matterServiceFactory = value => { matterOptions.push(value); return f.matter; };
  await f.platform.launch(); await f.platform.matterStart;
  assert.equal(f.published(), 2);
  assert.equal(options.length, 2);
  assert.equal(options[1].accountStoragePath, options[0].storagePath);
  assert.notEqual(options[1].storagePath, options[0].storagePath);
  assert.equal(options[1].services, false);
  assert.equal(runtimes[0].selected().homeId, '101');
  assert.equal(runtimes[1].selected().homeId, '111');
  assert.equal(runtimes[1].selected().homeOwner, '222');
  assert.equal(matterOptions[1].storagePath, matterOptions[0].storagePath);
  assert.notEqual(matterOptions[1].serialNumber, matterOptions[0].serialNumber);
  assert.equal(matterOptions[1].config.matterPort, 5541);
  await runtimes[0].pause(); assert.equal(runtimes[1].paused, true);
  await runtimes[0].credentialsChanged(); assert.equal(runtimes[1].paused, false);
  await f.platform.shutdown(); assert.ok(runtimes.every(r => r.closed));
});

test('a failed companion cannot break another camera or account authorization', async () => {
  const f = fixture(); let secondaryCalls = 0;
  f.runtime.region = 'cn'; f.runtime.pause = async () => {}; f.runtime.credentialsChanged = async () => {};
  f.platform.config.additionalCameras = ['404', '405'].map((deviceId, i) => ({
    deviceId, homeId: '101', homeOwner: '202', name: 'Extra', region: 'cn', matterPort: 5541 + i }));
  const companion = new EventEmitter(); let selected;
  companion.selected = () => selected; companion.select = async v => { selected = v; };
  companion.start = companion.stop = companion.close = companion.pause = companion.resume = companion.credentialsChanged = async () => {};
  f.platform.runtimeFactory = async value => {
    if (value.services !== false) return f.runtime;
    if (++secondaryCalls === 1) throw Error('PRIVATE_ACCOUNT_DETAILS');
    return companion;
  };
  await f.platform.launch(); await f.platform.matterStart;
  assert.equal(f.published(), 2);
  assert.equal(f.platform.additionalPlatforms.length, 1);
  await f.runtime.pause(); await f.runtime.credentialsChanged();
  assert.doesNotMatch(f.messages.join(' '), /PRIVATE_ACCOUNT/);
  await f.platform.shutdown();
});

test('a companion created while authorization starts inherits the account pause', async () => {
  const f = fixture(); let release, entered;
  const pending = new Promise(resolve => { entered = resolve; });
  f.runtime.region = 'cn'; f.runtime.pause = async () => { f.runtime.paused = true; };
  f.platform.config.additionalCameras = [{ deviceId: '404', homeId: '101', homeOwner: '202', region: 'cn', matterPort: 5541 }];
  const r = new EventEmitter(); let selected;
  r.selected = () => selected; r.select = async v => { selected = v; r.paused = false; };
  r.pause = async () => { r.paused = true; }; r.start = r.stop = r.close = async () => {};
  f.platform.runtimeFactory = async value => {
    if (value.services !== false) return f.runtime;
    entered(); return new Promise(resolve => { release = () => resolve(r); });
  };
  const launching = f.platform.launch(); await pending;
  await f.runtime.pause(); release(); await launching;
  assert.equal(r.paused, true);
  await f.platform.shutdown();
});
