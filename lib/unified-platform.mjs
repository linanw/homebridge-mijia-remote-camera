import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MijiaRemoteCameraPlatform, PLUGIN_NAME, PLATFORM_NAME } from './platform.mjs';
import { createMiotAccessory, getMiotCapabilities } from './miot-accessory.mjs';
import { MijiaProvider, resolveSpecification } from './mijia-provider.mjs';
import { resolveRuntimeAssets } from './runtime-assets.mjs';
import { acquireRuntimeLock } from './process-lock.mjs';
import { retireMetadata } from './matterdesk/metadata.mjs';
import { startRpcServer } from './rpc.mjs';
import { safeDiagnostics } from './diagnostics.mjs';
import { UnifiedAccounts, UnifiedInventory } from './unified-accounts.mjs';
import { LocalMiotProvider } from './local-miot.mjs';
import { REGIONS, accessoryIdentity, fail, hash, label, normalizeDevice, physicalKey, readPrivate, writePrivate } from './unified-config.mjs';

const bridgePath = fileURLToPath(new URL('../backend/bridge.jar', import.meta.url));

/** Unified controller. The original camera-only configuration remains a supported entry point. */
export class MijiaPlatform {
  constructor(log, config, api, options = {}) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.options = options;
    this.root = options.storagePath || join(api.user.storagePath(), 'mijia-remote-camera');
    this.directory = join(this.root, 'unified');
    this.configured = [];
    this.cameras = new Map();
    this.accessories = new Map();
    this.cached = new Map();
    this.cachedMatter = new Map();
    this.discovery = new Map();
    this.discoveryAt = new Map();
    this.stopping = false;
    this.legacyMode = !Array.isArray(this.config.accounts);
    if (this.legacyMode) {
      this.legacy = new MijiaRemoteCameraPlatform(log, this.config, api, { storagePath: this.root, ...options.legacyOptions });
    }
    api.on('didFinishLaunching', () => {
      this.launchPromise = this.launch().catch(() => log.error('米家统一管理初始化失败，请检查插件设置。'));
    });
    api.on('shutdown', () => {
      void this.shutdown().catch(() => log.warn('米家统一管理部分资源未能正常关闭。'));
    });
  }

  configureAccessory(accessory) { this.cached.set(accessory.UUID, accessory); }
  configureMatterAccessory(accessory) { this.cachedMatter.set(accessory.UUID, accessory); }

  legacyRegion() {
    const credentials = readPrivate(join(this.root, '.micam', 'credentials.json'), null, 65536);
    const selection = readPrivate(join(this.root, 'selection.json'));
    return [credentials?.region, selection?.region, this.config.accounts?.find(value => value?.id === 'legacy')?.region,
      this.config.region].find(region => REGIONS.has(region)) || 'cn';
  }

  legacySelection() {
    const account = { id: 'legacy', label: '原米家账户', region: this.legacyRegion() };
    const primary = readPrivate(join(this.root, 'selection.json'));
    const selection = [];
    if (primary) selection.push({ ...primary, name: this.config.cameraName || primary.name, matterPort: this.config.matterPort ?? 5540 });
    for (const value of Array.isArray(this.config.additionalCameras) ? this.config.additionalCameras : []) selection.push(value);
    const devices = [];
    for (const value of selection) {
      try {
        const device = normalizeDevice({ ...value, accountId: account.id, kind: 'camera' }, account);
        if (!devices.some(item => physicalKey(item) === physicalKey(device))) devices.push(device);
      } catch {}
    }
    return { account, devices };
  }

  /** Save the old camera storage locations before unified selection is applied. */
  legacyLocations() {
    const file = join(this.directory, 'legacy-cameras.json');
    const previous = readPrivate(file, {});
    const locations = new Map(Object.entries(previous).filter(([, value]) => value === 'primary' || value === 'additional'));
    const primary = readPrivate(join(this.root, 'selection.json'));
    if (primary && /^[0-9]{1,30}$/.test(primary.deviceId) && REGIONS.has(primary.region)) {
      locations.set(physicalKey(primary), 'primary');
    }
    const additional = Array.isArray(this.config.additionalCameras) ? this.config.additionalCameras : [];
    for (const value of additional) {
      if (value && /^[0-9]{1,30}$/.test(value.deviceId) && REGIONS.has(value.region)
        && !locations.has(physicalKey(value))) locations.set(physicalKey(value), 'additional');
    }
    // Old additional cameras may have been saved before the new settings UI
    // removed the legacy array. Inspect the existing, hashed selection directories.
    try {
      for (const name of readdirSync(join(this.root, 'cameras'))) {
        if (!/^[a-f0-9]{16}$/.test(name)) continue;
        const value = readPrivate(join(this.root, 'cameras', name, 'selection.json'));
        if (value && /^[0-9]{1,30}$/.test(value.deviceId) && REGIONS.has(value.region)
          && hash(value.deviceId).slice(0, 16) === name && !locations.has(physicalKey(value))) locations.set(physicalKey(value), 'additional');
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    writePrivate(file, Object.fromEntries(locations));
    return locations;
  }

  cameraLocation(device) {
    const key = physicalKey(device);
    const old = this.locations.get(key);
    if (old === 'primary') return { storagePath: this.root, identity: device.deviceId };
    if (old === 'additional') return { storagePath: join(this.root, 'cameras', hash(device.deviceId).slice(0, 16)), identity: device.deviceId };
    return { storagePath: join(this.root, 'cameras', hash(key).slice(0, 32)), identity: key };
  }

  async assets() {
    this.assetsPromise ??= Promise.resolve().then(() => (this.options.resolveAssets || resolveRuntimeAssets)({
      storagePath: this.root, config: this.config,
    })).catch(error => { this.assetsPromise = null; throw error; });
    return this.assetsPromise;
  }

  async launch() {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    chmodSync(this.directory, 0o700);
    this.lock = await acquireRuntimeLock(this.directory);
    if (this.stopping) { await this.lock.release(); return; }
    this.locations = this.legacyLocations();
    this.identityAliases = readPrivate(join(this.directory, 'identities.json'), {});
    this.local = this.options.createLocalProvider?.() || new LocalMiotProvider({ storagePath: join(this.directory, 'local') });
    this.accounts = new UnifiedAccounts({
      root: this.root, directory: this.directory, config: this.config, legacy: this.legacyMode,
      createProvider: this.options.createProvider || (async (profile, storagePath) => {
        const assets = await this.assets();
        return new MijiaProvider({ ...assets, bridgePath, storagePath, accountId: profile.id, region: profile.region });
      }),
      authFactory: this.options.authFactory,
      camerasForAccount: id => [...this.cameras.values()].filter(item => item.device.accountId === id).map(item => item.camera),
      onChange: id => { this.discoveryAt.delete(id); void this.scheduleRefresh(); },
    });
    this.accounts.init(this.legacyRegion());
    const ports = new Set(), keys = new Set();
    let invalid = false;
    for (const value of this.legacyMode ? [] : Array.isArray(this.config.devices) ? this.config.devices : []) {
      try {
        const profile = value.transport === 'lan' ? null : this.accounts.profile(value.accountId);
        if (profile && !this.accounts.active.has(profile.id)) throw fail('account_not_found');
        const device = normalizeDevice(value, profile);
        const key = physicalKey(device);
        if (keys.has(key) || (device.kind === 'camera' && ports.has(device.matterPort))
          || this.configured.some(other => (other.transport === 'lan' || device.transport === 'lan')
            && other.deviceId === device.deviceId && other.model === device.model)) throw fail('invalid_request');
        keys.add(key);
        if (device.kind === 'camera') ports.add(device.matterPort);
        this.configured.push(device);
      } catch { invalid = true; this.log.warn('米家设备配置无效或重复，已跳过该设备。'); }
    }
    this.inventory = new UnifiedInventory(this.directory, this.legacyMode ? this.legacySelection().devices : this.configured);
    this.rpc = await startRpcServer(this.directory, (method, payload) => this.request(method, payload));
    if (this.stopping) { await this.rpc.close(); this.rpc = undefined; return; }
    if (this.legacyMode) {
      writePrivate(join(this.directory, 'active-devices.json'), this.legacySelection().devices);
      return;
    }
    if (this.stopping) return;
    if (!invalid && Array.isArray(this.config.devices)) await this.retireRemoved();
    await this.scheduleRefresh();
    if (this.stopping) return;
    this.timer = setInterval(() => { void this.scheduleRefresh(); }, 30000);
    this.timer.unref();
  }

  async retireRemoved() {
    const desired = new Set(this.configured.map(device => this.api.hap.uuid.generate('mijia:' + this.identityFor(device))));
    const obsolete = [...this.cached.values()].filter(value => !desired.has(value.UUID) && value.context?.mijiaIdentity);
    if (obsolete.length) this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, obsolete);
    const previous = readPrivate(join(this.directory, 'active-devices.json'), this.legacySelection().devices);
    for (const device of Array.isArray(previous) ? previous : []) {
      if (this.configured.some(value => physicalKey(value) === physicalKey(device))) continue;
      const identity = device.kind === 'camera'
        ? 'camera-' + hash('MiCam-' + hash(this.cameraLocation(device).identity).slice(0, 16)).slice(0, 16)
        : this.identityFor(device);
      if (device.kind !== 'camera' && desired.has(this.api.hap.uuid.generate('mijia:' + identity))) continue;
      retireMetadata(this.root, 'mijia', identity);
      if (device.kind !== 'camera') {
        const uuid = this.api.hap.uuid.generate('mijia:' + identity);
        const cached = this.cachedMatter.get(uuid);
        if (cached) {
          try { await this.api.matter?.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [cached]); }
          catch { this.log.warn('一台已停用的米家 Matter 配件暂未能移除。'); }
        }
      }
    }
    writePrivate(join(this.directory, 'active-devices.json'), this.configured);
  }

  identityFor(device) {
    const value = this.identityAliases?.[physicalKey(device)];
    return typeof value === 'string' && /^mijia-[a-f0-9]{48}$/.test(value) ? value : accessoryIdentity(device);
  }

  async discover(id) {
    if (this.discovery.has(id)) return this.discovery.get(id);
    const profile = id === 'local' ? { id: 'local', region: 'local' } : this.accounts.profile(id);
    const promise = (id === 'local' ? this.local.discover() : this.accounts.call(id, 'discover')).then(result => {
      this.discoveryAt.set(id, Date.now());
      this.inventory.update(profile, result.devices);
      this.reconcileRoutes(profile, result);
      return result;
    }).catch(error => {
      this.inventory.unavailable(id);
      throw error;
    }).finally(() => this.discovery.delete(id));
    this.discovery.set(id, promise);
    return promise;
  }

  async importExisting() {
    // Import local credentials only after this explicit settings action. The
    // local provider reads the existing private config and returns verified IDs.
    const configPath = this.options.configPath || this.api.user.configPath();
    const imported = await this.local.importConfiguredDevices(configPath);
    const localDevices = Array.isArray(imported) ? imported : imported.devices;
    const profiles = this.accounts.list().filter(profile => profile.authenticated);
    const discoveries = await Promise.allSettled(profiles.map(profile => this.discover(profile.id)));
    const cloud = discoveries.flatMap(result => result.status === 'fulfilled' ? result.value.devices : []);
    const devices = [];
    for (const local of localDevices) {
      // Device information was read directly from the configured IP before
      // import. Only a unique matching cloud identity can replace its route.
      const matches = cloud.filter(row => row.deviceId === local.deviceId && row.model === local.model && row.ip === local.ip);
      const keys = new Map(matches.map(row => [physicalKey(row), row]));
      const match = keys.size === 1 ? keys.values().next().value : null;
      const device = match || local;
      if (match) {
        const active = this.configured.find(row => row.transport === 'lan' && row.deviceId === local.deviceId && row.model === local.model);
        if (active) this.identityAliases[physicalKey(match)] = this.identityFor(active);
      }
      this.inventory.add(local);
      devices.push(normalizeDevice(device, match ? this.accounts.profile(match.accountId) : null));
    }
    this.inventory.persist();
    writePrivate(join(this.directory, 'identities.json'), this.identityAliases);
    return { devices, failed: Number.isSafeInteger(imported?.failed) ? imported.failed : 0 };
  }

  scheduleRefresh() {
    if (this.stopping) return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.refresh().catch(() => this.log.warn('米家设备刷新暂时失败，将自动重试。'))
      .finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async refresh() {
    // The camera media path is independent of general-device discovery. Refresh
    // each selected account in parallel, with a slower cadence for home lists.
    const cameras = this.configured.filter(device => device.kind === 'camera');
    const groups = new Map();
    for (const device of this.configured) {
      const list = groups.get(device.accountId) || [];
      list.push(device);
      groups.set(device.accountId, list);
    }
    await Promise.allSettled([
      ...cameras.map(device => this.refreshDevice(device)),
      ...[...groups].map(async ([id, devices]) => {
        if (Date.now() - (this.discoveryAt.get(id) || 0) >= 5 * 60 * 1000) {
          // Allow the retained accessory to start even if discovery is offline.
          await this.discover(id).catch(() => {});
        }
        await Promise.allSettled(devices.filter(device => device.kind !== 'camera').map(device => this.refreshDevice(device)));
      }),
    ]);
  }

  reconcileRoutes(profile, result) {
    for (const device of this.configured.filter(item => item.accountId === profile.id)) {
      const matches = result.devices.filter(row => row.deviceId === device.deviceId && row.model === device.model);
      const exact = matches.find(row => row.homeId === device.homeId && row.homeOwner === device.homeOwner);
      // Never guess a household when a physical device appears in several
      // shared homes or the original home could not be read.
      const failed = result.failedHomes?.some(home => home.homeId === device.homeId && home.homeOwner === device.homeOwner);
      const relocated = !exact && !failed && matches.length === 1 ? matches[0] : null;
      if (relocated) {
        device.homeId = relocated.homeId;
        device.homeOwner = relocated.homeOwner;
        const camera = this.cameras.get(physicalKey(device))?.camera;
        if (camera?.runtime && !(camera.runtime.paused)) {
          void camera.runtime.select(device).catch(() => this.log.warn('米家摄像头家庭变更暂未同步。'));
        }
      }
    }
  }

  async refreshDevice(device) {
    if (this.stopping) return;
    const key = physicalKey(device);
    const cached = this.inventory.get(device);
    const row = cached && cached.model === device.model ? { ...device, ...cached, name: cached.name || device.name, kind: device.kind } : device;
    try {
      if (device.kind === 'camera') {
        if (!this.cameras.has(key)) await this.startCamera(device);
        return;
      }
      let adapter = this.accessories.get(key);
      if (!adapter) {
        const spec = await (this.options.resolveSpecification || resolveSpecification)(device.model, { storagePath: this.directory });
        const caps = getMiotCapabilities(spec);
        if (!caps || caps.kind !== (device.kind === 'lamp' ? 'light' : 'fan')) return;
        if (this.stopping) return;
        const identity = this.identityFor(device);
        const uuid = this.api.hap.uuid.generate('mijia:' + identity);
        adapter = (this.options.createAccessory || createMiotAccessory)({
          device: row, spec, provider: device.transport === 'lan' ? this.local : this.accounts.proxy(device.accountId), api: this.api, log: this.log,
          accessory: this.cached.get(uuid), identity, storagePath: this.root, pluginName: PLUGIN_NAME, platformName: PLATFORM_NAME,
        });
        adapter.hapAccessory.context.mijiaIdentity = identity;
        if (!this.cached.has(uuid)) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [adapter.hapAccessory]);
        else this.api.updatePlatformAccessories([adapter.hapAccessory]);
        this.accessories.set(key, adapter);
      } else await adapter.updateDevice(row);
      void Promise.resolve(adapter.registerMatter()).catch(() => this.log.warn('一台米家设备的 Matter 接入暂未就绪。'));
      await adapter.refresh();
    } catch {
      this.log.warn('一台米家设备暂未就绪，将自动重试。');
    }
  }

  async startCamera(device) {
    const profile = this.accounts.profile(device.accountId);
    const location = this.cameraLocation(device);
    const camera = new (this.options.cameraClass || MijiaRemoteCameraPlatform)(this.log,
      { ...this.config, ...device, cameraName: device.name, additionalCameras: undefined }, this.api, {
        services: false, storagePath: location.storagePath, accountStoragePath: this.accounts.path(profile),
        assetStoragePath: this.root, matterStoragePath: this.root, cameraIdentity: location.identity,
        initialSelection: device, manualPaused: this.cameraManuallyPaused(device),
        accountPaused: () => this.stopping || !this.accounts.credentials(profile),
        ...this.options.cameraOptions,
      });
    const key = physicalKey(device);
    this.cameras.set(key, { device, camera });
    try { await camera.launch(); }
    catch (error) {
      this.cameras.delete(key);
      await camera.shutdown().catch(() => {});
      throw error;
    }
  }

  cameraPauseFile(device) {
    return join(this.directory, 'camera-pause-' + hash(physicalKey(device)) + '.json');
  }

  cameraManuallyPaused(device) {
    // Marker existence is the persisted barrier. Malformed contents cannot
    // silently enable media after a restart; each physical camera has its own
    // marker so corruption or a route change does not affect other devices.
    try { lstatSync(this.cameraPauseFile(device)); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }

  async setCameraManualPause(payload, paused) {
    if (!payload || Object.keys(payload).length !== 3 || !REGIONS.has(payload.region)
      || typeof payload.deviceId !== 'string' || typeof payload.accountId !== 'string') throw fail('invalid_request');
    const key = physicalKey(payload);
    const item = this.cameras.get(key);
    if (!item?.camera.runtime || item.device.accountId !== payload.accountId) throw fail('device_not_found');
    const apply = async () => {
      if (this.stopping || this.cameras.get(key) !== item) throw fail('runtime_closed');
      const runtime = item.camera.runtime;
      if (typeof runtime.setManualPaused !== 'function') throw fail('runtime_unavailable');
      if (!paused) {
        if (!this.cameraManuallyPaused(item.device) && !runtime.manualPaused) return safeDiagnostics(runtime.status());
        const profile = this.accounts.profile(item.device.accountId);
        if (this.accounts.jobs.get(profile.id)?.busy) throw fail('auth_in_progress');
        if (!this.accounts.credentials(profile)) throw fail('authentication_required');
        if (runtime.manualPaused && !runtime.manualPauseReady) throw fail('runtime_in_use');
      }
      // Persist before the live state transition. An interrupted pause must
      // still prevent an autonomous media start when this camera restarts.
      const file = this.cameraPauseFile(item.device);
      try {
        if (paused) writePrivate(file, { version: 1 });
        else try { unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        // The marker's existence is the state; persist the directory entry
        // before acknowledging a change, including across process restart.
        const directory = openSync(this.directory, 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
      } catch { throw fail('storage_failed'); }
      await runtime.setManualPaused(paused);
      return safeDiagnostics(runtime.status());
    };
    // Only these two operations for the same camera are serialized. Account
    // discovery and the other devices continue using their existing paths.
    const result = (item.maintenanceOperation || Promise.resolve()).then(apply, apply);
    item.maintenanceOperation = result.catch(() => {});
    return result;
  }

  cameraFor(payload) {
    const item = [...this.cameras.values()].find(value => value.device.accountId === payload.accountId && value.device.deviceId === payload.deviceId);
    if (!item?.camera.runtime) throw fail('device_not_found');
    return item.camera;
  }

  cameraStatus(item) {
    const { camera, device } = item;
    const runtime = camera.runtime;
    return { accountId: device.accountId, deviceId: device.deviceId, name: label(device.name), model: label(device.model),
      ...(runtime ? {} : { manualPaused: this.cameraManuallyPaused(device) }),
      ...safeDiagnostics({ ...runtime?.status?.(), media: runtime?.mediaDiagnostics?.(), matter: runtime?.matterStatus?.() }),
      metadata: runtime?.metadataStatus?.() };
  }

  async request(method, payload) {
    if (this.legacyMode && this.accounts.refreshLegacy(this.legacyRegion())) {
      this.inventory.clear('legacy');
      for (const device of this.legacySelection().devices) this.inventory.add(device);
      this.inventory.persist();
      writePrivate(join(this.directory, 'active-devices.json'), this.legacySelection().devices);
    }
    if (method === 'accounts') return { accounts: this.accounts.list() };
    if (method === 'account.register') return this.accounts.register(payload);
    if (method === 'legacy.selection') return this.legacySelection();
    if (method === 'import.existing') return this.importExisting();
    if (method === 'discover') return this.discover(payload.accountId);
    if (method === 'inventory') return this.inventory.list();
    if (method.startsWith('auth.')) return this.accounts.auth(method, payload);
    if (method === 'status') return { accounts: this.accounts.list(), devices: this.inventory.list(),
      cameras: this.configured.filter(device => device.kind === 'camera').map(device =>
        this.cameraStatus(this.cameras.get(physicalKey(device)) || { device, camera: {} })) };
    if (method === 'camera.pause' || method === 'camera.resume') return this.setCameraManualPause(payload, method === 'camera.pause');
    const camera = this.cameraFor(payload), runtime = camera.runtime;
    const profile = this.accounts.profile(payload.accountId);
    if (this.accounts.jobs.get(profile.id)?.busy || !this.accounts.credentials(profile)) {
      // Read-only pairing/status remain usable when a cloud login expires.
      if (!['metadata.status', 'matter.pairing', 'matter.openWindow', 'matter.closeWindow'].includes(method)) {
        throw fail(this.accounts.jobs.get(profile.id)?.busy ? 'auth_in_progress' : 'authentication_required');
      }
    }
    if (method === 'metadata.status') return runtime.metadataStatus();
    if (method === 'metadata.refresh') return runtime.refreshMetadata({ expectedRevision: payload.expectedRevision, expectedSourceEpoch: payload.expectedSourceEpoch });
    if (method === 'metadata.sync') return runtime.setMetadataSync({ enabled: payload.enabled, expectedRevision: payload.expectedRevision, expectedSourceEpoch: payload.expectedSourceEpoch });
    if (method === 'metadata.update') return runtime.updateMetadata({ operation: payload.operation, name: payload.name, roomId: payload.roomId,
      expectedIdentity: payload.expectedIdentity, expectedSourceEpoch: payload.expectedSourceEpoch, expectedRevision: payload.expectedRevision });
    if (method === 'matter.pairing') return runtime.matterPairing();
    if (method === 'matter.openWindow') return runtime.matterOpenWindow();
    if (method === 'matter.closeWindow') return runtime.matterCloseWindow();
    if (method === 'ptz.capabilities') return runtime.getPtzCapabilities();
    if (method === 'ptz.move') return runtime.movePtz(payload.direction);
    if (method === 'night.get') return runtime.getNightVision();
    if (method === 'night.set') return runtime.setNightVision(payload.mode);
    if (method === 'resume') return runtime.resume();
    throw fail('invalid_request');
  }

  async shutdown() {
    if (this.stopping) return;
    this.stopping = true;
    clearInterval(this.timer);
    if (this.rpc) { const rpc = this.rpc; this.rpc = undefined; await rpc.close(); }
    await this.accounts?.close();
    await this.local?.close?.();
    await Promise.allSettled([...this.cameras.values()].map(item => item.camera.shutdown()));
    await Promise.allSettled([...this.accessories.values()].map(adapter => adapter.close()));
    await this.refreshing;
    await this.launchPromise;
    await this.lock?.release();
  }
}
