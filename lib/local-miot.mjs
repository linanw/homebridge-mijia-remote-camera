import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import protocol from './local-miot-process.cjs';

const helperPath = fileURLToPath(new URL('./local-miot-process.cjs', import.meta.url));
const fail = reason => Object.assign(new Error(reason), { reason });
const label = (value, fallback) => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cs}]/gu, ' ').trim().slice(0, 160) || fallback : fallback;
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const kinds = new Map([['zhimi.fan.za5', 'fan'], ['yeelink.light.lamp1', 'lamp']]);
const supportedReasons = new Set(['invalid_request', 'identity_mismatch', 'property_response_invalid', 'device_unavailable']);
const mac = value => typeof value === 'string' && /^(?:[a-f\d]{2}:){5}[a-f\d]{2}$/i.test(value) ? value.toUpperCase() : '';

async function readJson(file, maximum) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximum) return null;
    const bytes = await handle.readFile();
    try { return bytes.length <= maximum ? JSON.parse(bytes.toString('utf8')) : null; }
    finally { bytes.fill(0); }
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}

async function writeJson(directory, file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } catch { throw fail('storage_failed'); }
  finally { await unlink(temporary).catch(() => {}); }
}

function localRow(value) {
  return { transport: 'lan', accountId: 'local', region: 'local', homeId: '0', homeOwner: '0', homeName: '局域网',
    id: value.deviceId, deviceId: value.deviceId, name: value.name, model: value.model, kind: value.kind,
    ip: value.ip, mac: value.mac, online: value.online, roomId: '', roomName: '', sourceWritable: false };
}

function storedDevice(row) {
  if (!object(row) || kinds.get(row.model) !== row.kind || !protocol.didValid(row.deviceId) || !protocol.validAddress(row.ip)
    || !protocol.tokenValid(row.token)) return undefined;
  return { deviceId: row.deviceId, model: row.model, kind: row.kind, name: label(row.name, row.model), ip: row.ip,
    token: row.token.toLowerCase(), mac: mac(row.mac), online: row.online === true };
}

function candidates(config) {
  const selected = [];
  function collect(row, kind) {
    if (!object(row) || !protocol.validAddress(row.ip) || !protocol.tokenValid(row.token)) return;
    const model = row.model || undefined;
    if (model !== undefined && kinds.get(model) !== kind) return;
    const did = row.deviceId === undefined || row.deviceId === '' ? undefined : String(row.deviceId);
    if (did !== undefined && !protocol.didValid(did)) return;
    selected.push({ kind, ip: row.ip, token: row.token, name: label(row.name, kind === 'fan' ? 'Mi Fan' : 'Mi Desk Lamp'),
      ...(model ? { model } : {}), ...(did ? { deviceId: did } : {}) });
  }
  for (const item of Array.isArray(config.platforms) ? config.platforms : []) {
    if (item?.platform === 'xiaomifan' && Array.isArray(item.devices)) for (const row of item.devices) collect(row, 'fan');
  }
  for (const item of Array.isArray(config.accessories) ? config.accessories : []) {
    if (item?.accessory === 'mi-led-desk-lamp') collect(item, 'lamp');
  }
  if (selected.length > 100) throw fail('invalid_request');
  return selected;
}

/** A private, explicit migration path for known legacy LAN devices, with no scan or Xiaomi account required. */
export class LocalMiotProvider {
  constructor({ storagePath, spawnProcess = spawn, queryTimeoutMs = 25000 } = {}) {
    if (typeof storagePath !== 'string' || !storagePath) throw fail('invalid_request');
    this.storagePath = storagePath;
    this.file = join(storagePath, 'local-miot.json');
    this.spawnProcess = spawnProcess;
    this.queryTimeoutMs = queryTimeoutMs;
    this.children = new Set();
    this.pending = Promise.resolve();
    this.closed = false;
    this.exitHandler = () => { for (const child of this.children) child.kill('SIGKILL'); };
    if (spawnProcess === spawn) process.once('exit', this.exitHandler);
  }

  serialize(operation) {
    const result = this.pending.then(() => { if (this.closed) throw fail('runtime_closed'); return operation(); });
    this.pending = result.catch(() => {});
    return result;
  }

  async cache() {
    const value = await readJson(this.file, 1024 * 1024);
    if (value?.version !== 1 || !Array.isArray(value.devices) || value.devices.length > 100) return new Map();
    const rows = value.devices.map(storedDevice).filter(Boolean);
    return new Map(rows.map(row => [row.deviceId, row]));
  }

  save(cache) { return writeJson(this.storagePath, this.file, { version: 1, devices: [...cache.values()] }); }
  view(cache) { return { homes: [], devices: [...cache.values()].map(localRow) }; }
  async inventory() { return this.view(await this.cache()); }

  helper(request) {
    if (this.closed) return Promise.reject(fail('runtime_closed'));
    return new Promise((resolve, reject) => {
      let child, timer, settled = false, size = 0;
      const chunks = [];
      const finish = (error, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.children.delete(child);
        error ? reject(error) : resolve(value);
      };
      try {
        const env = { ...process.env };
        // miio-lite can emit raw authenticated packets and token bytes under DEBUG.
        delete env.DEBUG; delete env.NODE_DEBUG; delete env.NODE_OPTIONS;
        child = this.spawnProcess(process.execPath, [helperPath], { env, stdio: ['pipe', 'pipe', 'ignore'] });
        this.children.add(child);
        child.stdout.on('data', chunk => {
          size += chunk.length;
          if (size > 65536) { child.kill('SIGKILL'); finish(fail('device_unavailable')); }
          else chunks.push(chunk);
        });
        child.stdin.once('error', () => {});
        child.once('error', () => finish(fail('device_unavailable')));
        child.once('close', code => {
          if (this.closed) { finish(fail('runtime_closed')); return; }
          try {
            const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (code !== 0 || value?.success !== true) throw fail(supportedReasons.has(value?.reason) ? value.reason : 'device_unavailable');
            finish(null, value);
          } catch (error) { finish(error.reason ? error : fail('device_unavailable')); }
        });
        timer = setTimeout(() => { child.kill('SIGKILL'); finish(fail('device_unavailable')); }, this.queryTimeoutMs);
        child.stdin.end(JSON.stringify(request));
      } catch { child?.kill('SIGKILL'); finish(fail('device_unavailable')); }
    });
  }

  async probe(candidate) {
    const { kind, ip, token, model, deviceId } = candidate;
    const result = await this.helper({ operation: 'probe', kind, ip, token, model, deviceId });
    if (!protocol.didValid(result?.deviceId) || kinds.get(result.model) !== kind || result.ip !== ip || result.online !== true
      || deviceId !== undefined && deviceId !== result.deviceId || model !== undefined && model !== result.model) throw fail('identity_mismatch');
    return { deviceId: result.deviceId, model: result.model, kind, ip, token, name: candidate.name, mac: mac(result.mac), online: true };
  }

  /** Import only the explicitly named legacy plugin entries from Homebridge's private config. */
  importConfiguredDevices(configPath) {
    return this.serialize(async () => {
      if (typeof configPath !== 'string' || !configPath) throw fail('invalid_request');
      const config = await readJson(configPath, 16 * 1024 * 1024);
      if (!object(config)) throw fail('invalid_request');
      const cache = await this.cache();
      const selected = candidates(config);
      let failed = 0;
      for (const candidate of selected) {
        try {
          const verified = await this.probe(candidate);
          const old = cache.get(verified.deviceId);
          if (old && old.model !== verified.model) throw fail('identity_mismatch');
          verified.mac ||= old?.mac || '';
          cache.set(verified.deviceId, verified);
        } catch { failed++; }
      }
      if (selected.length > failed) await this.save(cache);
      return { ...this.view(cache), failed };
    });
  }

  discover() {
    return this.serialize(async () => {
      const cache = await this.cache();
      let failed = 0;
      for (const row of cache.values()) {
        try {
          const verified = await this.probe(row);
          verified.mac ||= row.mac;
          cache.set(row.deviceId, verified);
        } catch { row.online = false; failed++; }
      }
      if (cache.size) await this.save(cache);
      return { ...this.view(cache), failed };
    });
  }

  async context(device) {
    if (!object(device) || device.region !== 'local' || device.accountId !== 'local' || device.homeId !== '0' || device.homeOwner !== '0'
      || !protocol.didValid(device.deviceId) || kinds.get(device.model) !== device.kind) throw fail('invalid_request');
    const cache = await this.cache();
    const row = cache.get(device.deviceId);
    if (!row || row.model !== device.model) throw fail('identity_mismatch');
    return row;
  }

  properties(device, properties, write) {
    return this.serialize(async () => {
      if (!Array.isArray(properties) || !properties.length || properties.length > 16) throw fail('invalid_request');
      const row = await this.context(device);
      const requested = properties.map(property => {
        if (!object(property) || !Number.isInteger(property.siid) || property.siid < 1 || !Number.isInteger(property.piid) || property.piid < 1
          || write && !(typeof property.value === 'boolean' || Number.isFinite(property.value))) throw fail('invalid_request');
        return { siid: property.siid, piid: property.piid, ...(write ? { value: property.value } : {}) };
      });
      const result = await this.helper({ operation: write ? 'write' : 'read', ip: row.ip, token: row.token, kind: row.kind,
        model: row.model, deviceId: row.deviceId, properties: requested });
      if (result?.deviceId !== row.deviceId || result.model !== row.model || !Array.isArray(result.properties) || result.properties.length !== requested.length)
        throw fail('property_response_invalid');
      return result.properties.map((value, index) => {
        if (!object(value) || value.siid !== requested[index].siid || value.piid !== requested[index].piid || !Number.isInteger(value.code)
          || value.code === 0 && !(typeof value.value === 'boolean' || Number.isFinite(value.value))) throw fail('property_response_invalid');
        return { siid: value.siid, piid: value.piid, code: value.code, ...(value.code === 0 ? { value: value.value } : {}) };
      });
    });
  }

  readProperties(device, properties) { return this.properties(device, properties, false); }
  writeProperties(device, properties) { return this.properties(device, properties, true); }

  readMetadata(device) {
    return this.serialize(async () => {
      const row = await this.context(device);
      return { name: row.name, homeName: '局域网', roomId: '', roomName: '', rooms: [], sourceWritable: false,
        version: createHash('sha256').update(JSON.stringify([row.deviceId, row.model, row.name])).digest('hex') };
    });
  }
  writeMetadata(device) { return this.serialize(async () => { await this.context(device); throw fail('metadata_unsupported'); }); }

  close() {
    this.closed = true;
    process.off('exit', this.exitHandler);
    this.exitHandler();
  }
}
