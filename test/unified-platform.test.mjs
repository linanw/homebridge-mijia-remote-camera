import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MijiaPlatform } from '../lib/unified-platform.mjs';
import { UnifiedAccounts } from '../lib/unified-accounts.mjs';
import { AuthError } from '../lib/auth.mjs';
import { accessoryIdentity, hash, physicalKey } from '../lib/unified-config.mjs';

const account = (id, region = 'cn') => ({ id, label: id, region });
const device = (accountId, deviceId, kind, extra = {}) => ({
  accountId, deviceId, kind, model: kind === 'camera' ? 'chuangmi.camera.061a01' : kind === 'fan' ? 'zhimi.fan.za5' : 'yeelink.light.lamp1',
  name: kind + deviceId, homeId: '100', homeOwner: '200', ...extra,
});

async function credentials(root, id, uid, region) {
  const path = id === 'legacy' ? root : join(root, 'accounts', id);
  await mkdir(join(path, '.micam'), { recursive: true, mode: 0o700 });
  await writeFile(join(path, '.micam', 'credentials.json'), JSON.stringify({
    userId: uid, region, serviceToken: 'synthetic-secret', ssecurity: 'synthetic-key',
  }), { mode: 0o600 });
}

const spec = model => {
  const kind = model.includes('.fan.') ? 'fan' : 'light';
  return { type: 'urn:miot-spec-v2:device:' + kind + ':0000A001:model:1',
    services: [{ type: 'urn:miot-spec-v2:service:' + kind + ':00007801:model:1', iid: 2,
      properties: [{ type: 'urn:miot-spec-v2:property:on:00000006:model:1', iid: 1, format: 'bool', access: ['read', 'write'] }] }] };
};

function harness(root, config, data, localDevices = []) {
  const api = new EventEmitter();
  const cameras = [];
  const adapters = [];
  const providers = [];
  const registered = [];
  const removed = [];
  api.user = { storagePath: () => root, configPath: () => join(root, 'config.json') };
  api.hap = { uuid: { generate: hash } };
  api.registerPlatformAccessories = (_, __, accessories) => registered.push(...accessories);
  api.updatePlatformAccessories = () => {};
  api.unregisterPlatformAccessories = (_, __, accessories) => removed.push(...accessories);
  const log = { info() {}, warn() {}, error() {} };
  class Camera {
    constructor(_, config, __, options) {
      this.config = config; this.options = options; this.calls = []; cameras.push(this);
      this.runtime = {
        status: () => ({ state: 'ready', ready: true, authenticated: true, sourceUrl: 'not-for-ui' }),
        getNightVision: () => ({ mode: config.deviceId }),
        select: async value => { this.selection = { ...value }; },
        pause: async () => { this.calls.push('pause'); },
        resume: async () => { this.calls.push('resume'); },
        credentialsChanged: async () => { this.calls.push('credentials'); },
      };
    }
    async launch() { this.selection = { ...this.options.initialSelection }; }
    async shutdown() { this.closed = true; }
  }
  const platform = new MijiaPlatform(log, config, api, {
    storagePath: root, cameraClass: Camera,
    createProvider: async profile => {
      const provider = {
        discover: async () => {
          if (data[profile.id] instanceof Error) throw data[profile.id];
          return { homes: [], devices: data[profile.id] || [] };
        },
        readProperties: async () => [],
        close: () => { provider.closed = true; },
      };
      providers.push({ profile, provider });
      return provider;
    },
    createLocalProvider: () => ({
      discover: async () => ({ homes: [], devices: localDevices }),
      importConfiguredDevices: async () => ({ devices: localDevices }),
      close() {},
    }),
    resolveSpecification: async model => spec(model),
    createAccessory: options => {
      const instance = { options, hapAccessory: options.accessory || { UUID: hash('mijia:' + options.identity), context: {} },
        refresh: async () => { instance.refreshed = true; }, registerMatter: () => Promise.resolve(),
        updateDevice: async row => { instance.row = row; }, close: async () => { instance.closed = true; } };
      adapters.push(instance);
      return instance;
    },
  });
  return { api, platform, cameras, adapters, providers, registered, removed };
}

test('existing camera identities survive migration, multiple account/region/home routes are isolated, and offline profiles retain their accessories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mijia-u-'));
  const oldPrimary = device('legacy', '501', 'camera', { region: 'cn', matterPort: 5540 });
  const oldAdditional = device('legacy', '502', 'camera', { region: 'cn', homeId: '101', matterPort: 5541 });
  const storage = join(root, 'cameras', hash(oldAdditional.deviceId).slice(0, 16));
  await mkdir(storage, { recursive: true });
  await writeFile(join(root, 'selection.json'), JSON.stringify(oldPrimary));
  await writeFile(join(storage, 'selection.json'), JSON.stringify(oldAdditional));
  await Promise.all([
    credentials(root, 'legacy', '200', 'cn'),
    credentials(root, 'second', '300', 'cn'),
    credentials(root, 'europe', '400', 'de'),
  ]);
  const fan = device('second', '601', 'fan', { homeId: '200', homeOwner: '300', region: 'cn' });
  const lamp = device('europe', '601', 'lamp', { homeId: '300', homeOwner: '400', region: 'de' });
  const third = device('europe', '501', 'camera', { region: 'de', homeId: '300', homeOwner: '400', matterPort: 5542 });
  const data = { legacy: [oldPrimary, oldAdditional], second: [fan], europe: [lamp, third] };
  const config = { accounts: [account('legacy'), account('second'), account('europe', 'de')],
    devices: [oldPrimary, oldAdditional, fan, lamp, third] };
  const { platform, cameras, adapters, registered, providers } = harness(root, config, data);
  t.after(async () => { await platform.shutdown(); await rm(root, { recursive: true, force: true }); });
  await platform.launch();
  assert.equal(cameras.length, 3);
  assert.equal(cameras[0].options.cameraIdentity, '501');
  assert.equal(cameras[0].options.storagePath, root);
  assert.equal(cameras[1].options.storagePath, storage);
  assert.equal(cameras[2].options.cameraIdentity, 'de:501');
  assert.equal(cameras[2].options.accountStoragePath, join(root, 'accounts', 'europe'));
  assert.equal(cameras[2].options.assetStoragePath, root);
  assert.equal(cameras[2].options.matterStoragePath, root);
  assert.equal(adapters.length, 2);
  assert.equal(registered.length, 2);
  assert.notEqual(registered[0].UUID, registered[1].UUID);
  assert.deepEqual(new Set(providers.map(row => row.profile.id)), new Set(['legacy', 'second', 'europe']));
  assert.deepEqual(await platform.request('night.get', { accountId: 'legacy', deviceId: '501' }), { mode: '501' });
  await assert.rejects(platform.request('night.get', { accountId: 'second', deviceId: '501' }), { reason: 'device_not_found' });
  const status = await platform.request('status', {});
  assert.equal(status.cameras.length, 3);
  assert.equal(JSON.stringify(status).includes('not-for-ui'), false);
  assert.equal(JSON.stringify(status).includes('synthetic-secret'), false);
  data.europe = Object.assign(new Error('expired'), { reason: 'session_expired' });
  await assert.rejects(platform.discover('europe'));
  assert.equal(platform.inventory.list().filter(row => row.accountId === 'europe').length, 2);
  assert.equal(platform.inventory.list().find(row => row.accountId === 'europe').online, null);
  assert.equal(platform.inventory.list().filter(row => row.accountId === 'legacy').length, 2);
  data.second = [{ ...fan, homeId: '201', homeName: 'New home', roomId: '8', roomName: 'Office' }];
  await platform.discover('second');
  await platform.refreshDevice(platform.configured.find(row => row.accountId === 'second'));
  assert.equal(adapters.find(row => row.options.device.accountId === 'second').row.homeId, '201');
});

test('explicit old-config import prefers the uniquely verified cloud match and keeps a local device if cloud discovery lacks it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mijia-i-'));
  await credentials(root, 'legacy', '200', 'cn');
  const localFan = device('local', '601', 'fan', { transport: 'lan', region: 'local', homeId: '0', homeOwner: '0', ip: '192.0.2.5' });
  const localLamp = device('local', '602', 'lamp', { transport: 'lan', region: 'local', homeId: '0', homeOwner: '0', ip: '192.0.2.6' });
  const cloudLamp = device('legacy', '602', 'lamp', { region: 'cn', ip: '192.0.2.6' });
  const config = { accounts: [account('legacy')], devices: [] };
  const { platform } = harness(root, config, { legacy: [cloudLamp] }, [localFan, localLamp]);
  t.after(async () => { await platform.shutdown(); await rm(root, { recursive: true, force: true }); });
  await platform.launch();
  const result = await platform.request('import.existing', {});
  assert.equal(result.devices.length, 2);
  const fan = result.devices.find(row => row.kind === 'fan');
  assert.equal(fan.transport, 'lan'); assert.equal(fan.accountId, 'local');
  const lamp = result.devices.find(row => row.kind === 'lamp');
  assert.equal(lamp.accountId, 'legacy'); assert.equal(lamp.transport, undefined);
  assert.equal(JSON.stringify(result).includes('synthetic-secret'), false);
  assert.equal(JSON.stringify(result).includes('ip'), false);
  const rows = JSON.parse(await readFile(join(root, 'unified', 'inventory.json'), 'utf8'));
  assert.ok(rows.some(row => row.accountId === 'local'));
});

test('account authorization is pinned to one Xiaomi account and isolated by region/profile', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mijia-a-'));
  const directory = join(root, 'unified');
  await mkdir(directory);
  await credentials(root, 'one', '100', 'cn');
  await credentials(root, 'two', '200', 'de');
  const hooks = new Map();
  const config = { accounts: [account('one'), account('two', 'de')] };
  const accounts = new UnifiedAccounts({
    root, directory, config, legacy: false, createProvider: async () => ({ discover: async () => ({ devices: [] }) }),
    camerasForAccount: () => [],
    authFactory: ({ storagePath, beforeCommit }) => {
      hooks.set(storagePath, beforeCommit);
      return { start: async () => ({ loginId: 'login' }), status: () => ({ state: 'waiting' }), cancel: async () => {} };
    },
  });
  t.after(async () => { await accounts.close(); await rm(root, { recursive: true, force: true }); });
  accounts.init('cn');
  assert.throws(() => accounts.register(account('one', 'de')), { reason: 'account_conflict' });
  await accounts.auth('auth.start', { accountId: 'one', region: 'cn' });
  const commit = hooks.get(join(root, 'accounts', 'one'));
  await assert.rejects(commit({ userId: '999', region: 'cn' }), error => error instanceof AuthError && error.reason === 'account_mismatch');
  await assert.rejects(accounts.call('one', 'discover'), { reason: 'auth_in_progress' });
  assert.deepEqual(await accounts.call('two', 'discover'), { devices: [] });
  // A redirected or unreadable credential file is treated as an unavailable
  // account without hiding the other profiles or their authenticated sessions.
  await credentials(root, 'broken', '101', 'cn');
  const broken = join(root, 'accounts', 'broken', '.micam', 'credentials.json');
  await rm(broken);
  await symlink(join(root, 'accounts', 'one', '.micam', 'credentials.json'), broken);
  accounts.register(account('broken'));
  assert.equal(accounts.list().find(profile => profile.id === 'broken').authenticated, false);
  await assert.rejects(accounts.call('broken', 'discover'), { reason: 'authentication_required' });
  assert.deepEqual(await accounts.call('two', 'discover'), { devices: [] });
  await commit({ userId: '100', region: 'cn' });
  const output = JSON.stringify(accounts.list());
  assert.equal(output.includes('ownerFingerprint'), false);
  assert.equal(output.includes('synthetic-secret'), false);
});
