import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REGIONS = new Set(['cn', 'sg', 'de', 'us', 'ru', 'i2']);
const REASONS = new Set(['authentication_required', 'session_expired', 'invalid_home_selection', 'invalid_home_response',
  'missing_home_owner', 'invalid_device_response', 'device_pagination_incomplete', 'home_request_failed', 'home_request_rejected',
  'invalid_request', 'metadata_conflict', 'metadata_not_owner', 'metadata_unconfirmed', 'metadata_not_applied', 'metadata_incomplete',
  'metadata_unavailable', 'device_not_in_home', 'property_response_invalid', 'cloud_unavailable', 'query_timeout', 'runtime_closed',
  'storage_failed', 'specification_unavailable']);
const fail = reason => Object.assign(new Error(REASONS.has(reason) ? reason : 'cloud_unavailable'),
  { reason: REASONS.has(reason) ? reason : 'cloud_unavailable' });
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && /^[0-9]{1,30}$/.test(value);
const key = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\p{Cc}]/u.test(value);
const label = value => typeof value === 'string' ? value.replace(/[\p{Cc}]/gu, ' ').trim().slice(0, 160) : '';
const hash = value => createHash('sha256').update(value).digest('hex');
const fingerprint = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const tuple = value => JSON.stringify([value.homeOwner, value.homeId, value.deviceId]);
const validMac = value => typeof value === 'string' && /^(?:[a-f\d]{12}|[a-f\d]{2}([:-])(?:[a-f\d]{2}\1){4}[a-f\d]{2})$/i.test(value)
  ? value.replace(/[:-]/g, '').toLowerCase().match(/../g).join(':') : '';
const emptyInventory = () => ({ homes: [], devices: [] });
const MAX_CACHE = 16 * 1024 * 1024;

async function privateJson(file, maximum) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > maximum) return null;
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > info.size) return null;
    try { return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')); }
    finally { buffer.fill(0); }
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}

async function atomicJson(directory, file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } catch { throw fail('storage_failed'); }
  finally { await unlink(temporary).catch(() => {}); }
}

function kindOf(device) {
  if (device.camera === true || /(?:^|\.)camera(?:\.|$)/.test(device.model)) return 'camera';
  if (/(?:^|\.)fan(?:\.|$)/.test(device.model)) return 'fan';
  if (/(?:^|\.)(?:light|lamp)(?:\.|$)/.test(device.model)) return 'lamp';
  return 'unsupported';
}

function projectInventory(value, accountId, region) {
  if (!object(value) || !Array.isArray(value.homes) || !Array.isArray(value.devices) || value.homes.length > 1000
    || value.devices.length > 20000) throw fail('invalid_home_response');
  const identities = new Set(), deviceIdentities = new Set();
  const homes = value.homes.map(home => {
    if (!object(home) || !id(home.homeId) || !id(home.homeOwner) || !Array.isArray(home.rooms) || home.rooms.length > 1000) throw fail('invalid_home_response');
    const homeIdentity = JSON.stringify([home.homeOwner, home.homeId]);
    if (identities.has(homeIdentity)) throw fail('invalid_home_response');
    identities.add(homeIdentity);
    const roomIdentities = new Set();
    const rooms = home.rooms.map(room => {
      if (!object(room) || !id(room.id) || roomIdentities.has(room.id)) throw fail('invalid_home_response');
      roomIdentities.add(room.id);
      return { id: room.id, name: label(room.name) };
    });
    return { homeId: home.homeId, homeOwner: home.homeOwner, name: label(home.name), rooms, sourceWritable: home.sourceWritable === true };
  });
  const devices = value.devices.map(device => {
    if (!object(device) || !key(device.deviceId) || typeof device.model !== 'string' || device.model.length > 128 || !identities.has(JSON.stringify([device.homeOwner, device.homeId]))
      || deviceIdentities.has(tuple(device))) throw fail('invalid_device_response');
    deviceIdentities.add(tuple(device));
    const home = homes.find(home => home.homeId === device.homeId && home.homeOwner === device.homeOwner);
    const room = home.rooms.find(room => room.id === device.roomId);
    return { id: device.deviceId, deviceId: device.deviceId, name: label(device.name), model: device.model,
      kind: kindOf(device), accountId, region, homeId: home.homeId, homeOwner: home.homeOwner, homeName: home.name,
      roomId: room?.id ?? '', roomName: room?.name ?? '', online: device.online === true,
      ip: typeof device.ip === 'string' && !device.ip.includes('%') && isIP(device.ip) ? device.ip : '', mac: validMac(device.mac),
      sourceWritable: home.sourceWritable };
  });
  return { homes, devices };
}

/** Every instance owns one private Xiaomi account-region session and its discovered inventory. */
export class MijiaProvider {
  constructor({ storagePath, javaPath, jarPath, bridgePath = fileURLToPath(new URL('../backend/bridge.jar', import.meta.url)),
    accountId, region, spawnProcess = spawn, queryTimeoutMs = 90000 } = {}) {
    if (![storagePath, javaPath, jarPath, bridgePath].every(value => typeof value === 'string' && value.length)
      || !/^[A-Za-z0-9_-]{1,64}$/.test(accountId ?? '') || !REGIONS.has(region)) throw fail('invalid_request');
    Object.assign(this, { storagePath, javaPath, jarPath, bridgePath, accountId, region, spawnProcess, queryTimeoutMs });
    this.credentialsFile = join(storagePath, '.micam', 'credentials.json');
    this.inventoryFile = join(storagePath, 'mijia-inventory.json');
    this.chain = Promise.resolve();
    this.children = new Set();
    this.closed = false;
    this.exitHandler = () => { for (const child of this.children) child.kill('SIGKILL'); };
    if (spawnProcess === spawn) process.once('exit', this.exitHandler);
  }

  async session() {
    const credentials = await privateJson(this.credentialsFile, 16384);
    if (credentials?.region !== this.region || !id(credentials?.userId)) return null;
    return { binding: hash(`${this.region}:${credentials.userId}`), authenticated: ['serviceToken', 'ssecurity']
      .every(field => typeof credentials[field] === 'string' && credentials[field].length > 0) };
  }

  async status() {
    return { region: this.region, authenticated: (await this.session())?.authenticated === true };
  }

  async cached() {
    const cache = await privateJson(this.inventoryFile, MAX_CACHE);
    if (cache?.version !== 1 || cache.accountId !== this.accountId || cache.region !== this.region || !fingerprint(cache.binding)) return null;
    try { return { binding: cache.binding, ...projectInventory(cache, this.accountId, this.region) }; }
    catch { return null; }
  }

  /** Safe projection for settings. Opening the panel never makes a cloud request. */
  async inventory() {
    const [session, cache] = await Promise.all([this.session(), this.cached()]);
    if (!cache || session && session.binding !== cache.binding) return emptyInventory();
    return { homes: cache.homes, devices: cache.devices.map(device => session?.authenticated ? device : { ...device, online: false }) };
  }

  serialize(operation) {
    const run = () => { if (this.closed) throw fail('runtime_closed'); return operation(); };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => {});
    return result;
  }

  helper(request) {
    if (this.closed) return Promise.reject(fail('runtime_closed'));
    return new Promise((resolve, reject) => {
      let child, timer, settled = false, size = 0;
      const chunks = [];
      const finish = (error, result) => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.children.delete(child);
        error ? reject(error) : resolve(result);
      };
      try {
        const env = { ...process.env };
        delete env.JAVA_TOOL_OPTIONS; delete env._JAVA_OPTIONS; delete env.JDK_JAVA_OPTIONS;
        child = this.spawnProcess(this.javaPath, ['-Xmx256m', `-Duser.home=${this.storagePath}`, '-cp',
          `${this.jarPath}${delimiter}${this.bridgePath}`, 'mijia.bridge.MijiaCloud'], { cwd: this.storagePath, env, stdio: ['pipe', 'pipe', 'ignore'] });
        this.children.add(child);
        child.stdout.on('data', chunk => {
          size += chunk.length;
          if (size > MAX_CACHE) { child.kill('SIGKILL'); finish(fail('cloud_unavailable')); }
          else chunks.push(chunk);
        });
        child.once('error', () => finish(fail('cloud_unavailable')));
        child.stdin.once('error', () => { /* The helper can exit before consuming stdin. */ });
        child.once('close', code => {
          if (this.closed) { finish(fail('runtime_closed')); return; }
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (code !== 0 || result?.success !== true) throw fail(result?.reason);
            finish(null, result);
          } catch (error) { finish(error.reason ? error : fail('cloud_unavailable')); }
        });
        timer = setTimeout(() => { child.kill('SIGKILL'); finish(fail('query_timeout')); }, this.queryTimeoutMs);
        child.stdin.end(JSON.stringify({ ...request, region: this.region }));
      } catch { child?.kill(); finish(fail('cloud_unavailable')); }
    });
  }

  discover() {
    return this.serialize(async () => {
      const session = await this.session();
      if (!session?.authenticated) throw fail('authentication_required');
      const result = await this.helper({ operation: 'discover' });
      if (result.binding !== session.binding || (await this.session())?.binding !== session.binding) throw fail('authentication_required');
      const projected = projectInventory(result, this.accountId, this.region);
      const failedHomes = Array.isArray(result.failedHomes) ? result.failedHomes.filter(home =>
        id(home?.homeId) && id(home?.homeOwner) && projected.homes.some(item => item.homeId === home.homeId && item.homeOwner === home.homeOwner))
        .map(home => ({ homeId: home.homeId, homeOwner: home.homeOwner, reason: fail(home.reason).reason })) : [];
      const previous = await this.cached();
      if (previous?.binding === session.binding) {
        const last = new Map(previous.devices.map(device => [tuple(device), device]));
        for (const device of projected.devices) {
          const old = last.get(tuple(device));
          if (old && old.model === device.model && !device.online) {
            device.ip ||= old.ip; device.mac ||= old.mac;
          }
        }
        for (const old of previous.devices) {
          if (failedHomes.some(home => home.homeId === old.homeId && home.homeOwner === old.homeOwner) && !projected.devices.some(device => tuple(device) === tuple(old))) {
            projected.devices.push({ ...old, online: false });
          }
        }
      }
      await atomicJson(this.storagePath, this.inventoryFile, { version: 1, accountId: this.accountId, region: this.region,
        binding: session.binding, ...projected });
      return { ...projected, failedHomes };
    });
  }

  async context(device) {
    const [session, cache] = await Promise.all([this.session(), this.cached()]);
    if (!session?.authenticated || session.binding !== cache?.binding) throw fail('authentication_required');
    if (!object(device) || device.accountId !== this.accountId || device.region !== this.region || !id(device.homeId) || !id(device.homeOwner)
      || !key(device.deviceId) || !key(device.model)) throw fail('invalid_request');
    if (!cache.devices.some(row => tuple(row) === tuple(device) && row.model === device.model)) throw fail('device_not_in_home');
    return { binding: session.binding, homeId: device.homeId, homeOwner: device.homeOwner, deviceId: device.deviceId, model: device.model };
  }

  properties(device, properties, write) {
    return this.serialize(async () => {
      if (!Array.isArray(properties) || properties.length === 0 || properties.length > 64) throw fail('invalid_request');
      const requested = properties.map(property => {
        if (!object(property) || !Number.isInteger(property.siid) || property.siid < 1 || !Number.isInteger(property.piid) || property.piid < 1
          || write && !(typeof property.value === 'boolean' || Number.isFinite(property.value) || typeof property.value === 'string' && property.value.length <= 256)) {
          throw fail('invalid_request');
        }
        return { siid: property.siid, piid: property.piid, ...(write ? { value: property.value } : {}) };
      });
      const context = await this.context(device);
      const result = await this.helper({ ...context, operation: write ? 'write' : 'read', properties: requested });
      if (!Array.isArray(result.properties) || result.properties.length !== requested.length) throw fail('property_response_invalid');
      return result.properties.map((row, index) => {
        if (!object(row) || row.siid !== requested[index].siid || row.piid !== requested[index].piid || !Number.isInteger(row.code)
          || row.code === 0 && !(typeof row.value === 'boolean' || Number.isFinite(row.value) || typeof row.value === 'string')) throw fail('property_response_invalid');
        return { siid: row.siid, piid: row.piid, code: row.code, ...(row.code === 0 ? { value: row.value } : {}) };
      });
    });
  }

  readProperties(device, properties) { return this.properties(device, properties, false); }
  writeProperties(device, properties) { return this.properties(device, properties, true); }

  readMetadata(device) {
    return this.serialize(async () => this.metadata(await this.context(device)));
  }

  async metadata(context, action = {}) {
    const result = await this.helper({ ...context, operation: 'metadata', ...action });
    if (result.homeId !== context.homeId || result.homeOwner !== context.homeOwner || result.deviceId !== context.deviceId
      || !fingerprint(result.version) || !Array.isArray(result.rooms)) throw fail('metadata_unavailable');
    return { name: label(result.name), homeName: label(result.homeName), roomId: id(result.roomId) ? result.roomId : '',
      roomName: label(result.roomName), rooms: result.rooms.map(room => ({ id: room.id, name: label(room.name) })),
      sourceWritable: result.sourceWritable === true, version: result.version };
  }

  writeMetadata(device, { name, roomId, version } = {}) {
    return this.serialize(async () => {
      if (name === undefined && roomId === undefined || name !== undefined && (typeof name !== 'string' || !name.trim()
        || name.trim() !== name || Buffer.byteLength(name) > 160 || /[\p{Cc}\p{Cs}]/u.test(name))
        || roomId !== undefined && !id(roomId)) throw fail('invalid_request');
      const context = await this.context(device);
      let current = await this.metadata(context);
      if (version !== undefined && current.version !== version) throw fail('metadata_conflict');
      if (!current.sourceWritable) throw fail('metadata_not_owner');
      if (roomId !== undefined && roomId !== current.roomId && (roomId === context.homeId || !current.rooms.some(room => room.id === roomId))) throw fail('invalid_request');
      if (name !== undefined && current.name !== name) current = await this.metadata(context, { operation: 'rename', value: name, version: current.version });
      if (roomId !== undefined && current.roomId !== roomId) current = await this.metadata(context, { operation: 'move', value: roomId, version: current.version });
      return current;
    });
  }

  close() {
    this.closed = true;
    process.off('exit', this.exitHandler);
    this.exitHandler();
  }
}

const MODEL = /^[A-Za-z0-9._-]{1,128}$/;
const SPEC_TYPE = /^urn:miot-spec-v2:device:[a-z0-9-]+:[a-f0-9]{8}:[a-z0-9._-]+:\d+$/i;
let catalog;
const resolved = new Map();

async function fetchJson(url, maximum, fetcher) {
  try {
    const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (!response.ok || !response.body) throw fail('specification_unavailable');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maximum) throw fail('specification_unavailable');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { throw fail('specification_unavailable'); }
}

function validSpecification(specification) {
  return object(specification) && SPEC_TYPE.test(specification.type) && Array.isArray(specification.services)
    && specification.services.length > 0 && specification.services.length <= 1000;
}

/** Xiaomi's published per-model MIoT contract (public API, no account credentials). */
export async function resolveSpecification(model, { storagePath, fetcher = fetch } = {}) {
  if (typeof model !== 'string' || !MODEL.test(model)) throw fail('invalid_request');
  const file = storagePath ? join(storagePath, 'specifications', `${hash(model)}.json`) : null;
  if (file) {
    const saved = await privateJson(file, 1024 * 1024);
    if (saved?.model === model && validSpecification(saved.specification)) return saved.specification;
  }
  if (fetcher === fetch && resolved.has(model)) return resolved.get(model);
  try {
    const load = async () => {
      const index = await fetchJson('https://miot-spec.org/miot-spec-v2/instances?status=all', 20 * 1024 * 1024, fetcher);
      if (!Array.isArray(index?.instances)) throw fail('specification_unavailable');
      const latest = new Map();
      for (const entry of index.instances) {
        if (!object(entry) || entry.status !== 'released' || !MODEL.test(entry.model) || !SPEC_TYPE.test(entry.type) || !Number.isSafeInteger(entry.version)) continue;
        if (!latest.has(entry.model) || latest.get(entry.model).version < entry.version) latest.set(entry.model, entry);
      }
      return latest;
    };
    if (fetcher === fetch && !catalog) catalog = load().catch(error => { catalog = undefined; throw error; });
    const index = await (fetcher === fetch ? catalog : load());
    const entry = index.get(model);
    if (!entry) throw fail('specification_unavailable');
    const specification = await fetchJson(`https://miot-spec.org/miot-spec-v2/instance?${new URLSearchParams({ type: entry.type })}`, 1024 * 1024, fetcher);
    if (!validSpecification(specification) || specification.type !== entry.type) throw fail('specification_unavailable');
    if (fetcher === fetch) resolved.set(model, specification);
    if (file) await atomicJson(join(storagePath, 'specifications'), file, { model, specification });
    return specification;
  } catch (error) { throw error.reason ? error : fail('specification_unavailable'); }
}
