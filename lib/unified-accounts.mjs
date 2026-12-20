import { randomUUID } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { AuthError, BrowserLoginManager } from './auth.mjs';
import { createRpcClient } from './rpc.mjs';
import { fail, hash, label, normalizeProfile, publicInventoryRow, readPrivate, writePrivate } from './unified-config.mjs';

/** Account profiles are separate authorization boundaries, even when their regions coincide. */
export class UnifiedAccounts {
  constructor({ root, directory, config, legacy, createProvider, authFactory, onChange, camerasForAccount }) {
    this.root = root;
    this.directory = directory;
    this.config = config;
    this.legacy = legacy;
    this.createProvider = createProvider;
    this.authFactory = authFactory || (options => new BrowserLoginManager(options));
    this.onChange = onChange;
    this.camerasForAccount = camerasForAccount;
    this.profiles = new Map();
    this.active = new Set();
    this.jobs = new Map();
    this.providerPromises = new Map();
    this.pending = new Map();
    this.file = join(directory, 'profiles.json');
  }

  init(legacyRegion) {
    const saved = readPrivate(this.file, []);
    for (const value of Array.isArray(saved) ? saved : []) {
      try {
        const profile = normalizeProfile(value);
        if (/^[a-f0-9]{64}$/.test(value.ownerFingerprint || '')) profile.ownerFingerprint = value.ownerFingerprint;
        this.profiles.set(profile.id, profile);
      } catch {}
    }
    if (this.legacy) {
      this.refreshLegacy(legacyRegion);
      this.active.add('legacy');
    } else if (!this.profiles.has('legacy')) this.register({ id: 'legacy', label: '原米家账户', region: legacyRegion });
    for (const value of Array.isArray(this.config.accounts) ? this.config.accounts : []) {
      try {
        this.register(value);
        this.active.add(value.id);
      } catch { /* Invalid or conflicting profile cannot affect valid profiles. */ }
    }
  }

  path(profile) {
    return profile.id === 'legacy' ? this.root : join(this.root, 'accounts', profile.id);
  }

  credentials(profile) {
    let value;
    try { value = readPrivate(join(this.path(profile), '.micam', 'credentials.json'), null, 65536); }
    catch { return null; }
    if (!value || !/^(0|[1-9][0-9]{0,29})$/.test(value.userId || '')
      || value.region !== profile.region || !['serviceToken', 'ssecurity'].every(key => typeof value[key] === 'string' && value[key])) return null;
    const fingerprint = hash(profile.region + ':' + value.userId);
    if (profile.ownerFingerprint && fingerprint !== profile.ownerFingerprint) return null;
    return { fingerprint };
  }

  persist() { writePrivate(this.file, [...this.profiles.values()]); }

  refreshLegacy(region) {
    if (!this.legacy) return false;
    const old = this.profiles.get('legacy');
    const profile = normalizeProfile({ id: 'legacy', label: old?.label || '原米家账户', region });
    const credentials = this.credentials(profile);
    if (credentials) profile.ownerFingerprint = credentials.fingerprint;
    else if (old?.region === region && old?.ownerFingerprint) profile.ownerFingerprint = old.ownerFingerprint;
    const changed = old?.region !== region || old?.ownerFingerprint !== profile.ownerFingerprint;
    if (changed) {
      this.profiles.set('legacy', profile);
      this.persist();
      this.providerPromises.get('legacy')?.then(provider => provider.close?.()).catch(() => {});
      this.providerPromises.delete('legacy');
    }
    return changed;
  }

  register(value) {
    const profile = normalizeProfile({ ...value, id: value.id ?? randomUUID() });
    const previous = this.profiles.get(profile.id);
    if (previous && previous.region !== profile.region) throw fail('account_conflict');
    if (previous?.ownerFingerprint) profile.ownerFingerprint = previous.ownerFingerprint;
    const credentials = this.credentials(profile);
    if (credentials) profile.ownerFingerprint = credentials.fingerprint;
    this.profiles.set(profile.id, profile);
    this.persist();
    return this.public(profile);
  }

  public(profile) {
    return { id: profile.id, label: profile.label, region: profile.region,
      authenticated: Boolean(this.credentials(profile)), configured: this.active.has(profile.id) };
  }

  list() { return [...this.profiles.values()].map(profile => this.public(profile)); }

  profile(id) {
    const profile = this.profiles.get(id);
    if (!profile) throw fail('account_not_found');
    return profile;
  }

  async provider(profile) {
    if (!this.providerPromises.has(profile.id)) {
      const promise = Promise.resolve().then(() => this.createProvider(profile, this.path(profile)))
        .catch(error => { this.providerPromises.delete(profile.id); throw error; });
      this.providerPromises.set(profile.id, promise);
    }
    return this.providerPromises.get(profile.id);
  }

  /** Block new requests while the same profile replaces its session and wait for outstanding writes. */
  async call(id, method, ...args) {
    const profile = this.profile(id);
    if (this.closed || this.jobs.get(id)?.busy) throw fail('auth_in_progress');
    if (!this.credentials(profile)) throw fail('authentication_required');
    const pending = this.pending.get(id) || new Set();
    this.pending.set(id, pending);
    const work = this.provider(profile).then(provider => provider[method](...args));
    pending.add(work);
    try { return await work; }
    finally { pending.delete(work); }
  }

  proxy(id) {
    return Object.fromEntries(['readProperties', 'writeProperties', 'readMetadata', 'writeMetadata']
      .map(method => [method, (...args) => this.call(id, method, ...args)]));
  }

  async auth(method, payload) {
    if (this.closed) throw fail('runtime_closed');
    const profile = this.profile(payload.accountId);
    if (payload.region !== undefined && payload.region !== profile.region) throw fail('account_conflict');
    if (this.legacy && profile.id === 'legacy') {
      // In the old mode the original RPC owns the camera authorization barrier.
      const result = await createRpcClient(this.root).request(method, { region: profile.region, loginId: payload.loginId });
      if (result.success) {
        // Legacy mode historically permits a login replacement. The new profile
        // becomes pinned only after the migration into unified mode.
        const credentials = readPrivate(join(this.root, '.micam', 'credentials.json'), null, 65536);
        if (credentials?.region === profile.region && credentials.userId) {
          profile.ownerFingerprint = hash(profile.region + ':' + credentials.userId);
          this.persist();
        }
      }
      return result;
    }
    let job = this.jobs.get(profile.id);
    if (!job) {
      const directory = this.path(profile);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o700);
      job = { busy: false, queue: Promise.resolve() };
      job.auth = this.authFactory({ storagePath: directory, beforeCommit: async credentials => {
        const current = this.profile(profile.id);
        const fingerprint = hash(current.region + ':' + credentials.userId);
        if (credentials.region !== current.region || (current.ownerFingerprint && current.ownerFingerprint !== fingerprint)) {
          throw new AuthError('account_mismatch');
        }
        await Promise.allSettled([...this.pending.get(profile.id) || []]);
        await Promise.all(this.camerasForAccount(profile.id).map(camera => camera.runtime?.pause?.()));
        current.ownerFingerprint = fingerprint;
        this.persist();
      } });
      this.jobs.set(profile.id, job);
    }
    const finish = async () => {
      if (!job.busy || ['starting', 'waiting'].includes(job.auth.status().state)) return;
      clearInterval(job.timer);
      const authenticated = Boolean(this.credentials(this.profile(profile.id)));
      try {
        if (authenticated && !this.closed) {
          const oldProvider = this.providerPromises.get(profile.id);
          this.providerPromises.delete(profile.id);
          await oldProvider?.then(provider => provider.close?.()).catch(() => {});
          await Promise.allSettled(this.camerasForAccount(profile.id).map(async camera => {
            await camera.runtime?.credentialsChanged?.();
            camera.runtime?.startMetadataSync?.();
            await camera.runtime?.resume?.();
          }));
        }
      } finally {
        job.busy = false;
      }
      if (authenticated && !this.closed) this.onChange?.(profile.id);
    };
    const execute = async () => {
      if (this.closed) throw fail('runtime_closed');
      if (method === 'auth.start') {
        clearInterval(job.timer);
        job.busy = true;
        try {
          const offer = await job.auth.start({ region: profile.region });
          job.timer = setInterval(() => {
            job.queue = job.queue.then(finish, finish).catch(() => {});
          }, 1000);
          job.timer.unref();
          return offer;
        } catch (error) { job.busy = false; throw error; }
      }
      if (method === 'auth.cancel') await job.auth.cancel(payload.loginId);
      const status = job.auth.status(payload.loginId);
      await finish();
      return status;
    };
    const result = job.queue.then(execute, execute);
    job.queue = result.catch(() => {});
    return result;
  }

  async close() {
    this.closed = true;
    for (const job of this.jobs.values()) clearInterval(job.timer);
    await Promise.allSettled([...this.providerPromises.values()].map(promise => promise.then(provider => provider.close?.())));
    await Promise.allSettled([...this.jobs.values()].map(async job => {
      await job.auth.cancel();
      await job.queue;
    }));
    await Promise.allSettled([...this.pending.values()].flatMap(values => [...values]));
  }
}

/** Retain discovered and configured devices during network/authentication failures. */
export class UnifiedInventory {
  constructor(directory, configured) {
    this.file = join(directory, 'inventory.json');
    const previous = readPrivate(this.file, []);
    this.rows = new Map();
    for (const value of Array.isArray(previous) ? previous : []) this.add(value);
    for (const device of configured) this.add(device, { retain: true });
    this.persist();
  }

  key(value) { return JSON.stringify([value.accountId, value.region, value.homeOwner, value.homeId, value.deviceId]); }

  add(value, { retain = false } = {}) {
    const row = publicInventoryRow(value);
    if (!row) return;
    const key = this.key(row);
    const previous = this.rows.get(key);
    if (retain && previous) return;
    this.rows.set(key, { ...row, ip: row.ip || previous?.ip || '', mac: row.mac || previous?.mac || '' });
  }

  update(profile, discovered) {
    // Discovery is authoritative for this profile only. Previously seen devices
    // remain visible with availability unknown if temporarily omitted.
    for (const [key, row] of this.rows) {
      if (row.accountId === profile.id) this.rows.set(key, { ...row, online: null });
    }
    for (const value of discovered) this.add({ ...value, accountId: profile.id, region: profile.region });
    this.persist();
  }

  unavailable(profileId) {
    for (const [key, row] of this.rows) {
      if (row.accountId === profileId) this.rows.set(key, { ...row, online: null });
    }
    this.persist();
  }

  clear(profileId) {
    for (const [key, row] of this.rows) if (row.accountId === profileId) this.rows.delete(key);
    this.persist();
  }

  get(device) { return this.rows.get(this.key(device)); }
  list() { return [...this.rows.values()]; }
  persist() { writePrivate(this.file, this.list()); }
}
