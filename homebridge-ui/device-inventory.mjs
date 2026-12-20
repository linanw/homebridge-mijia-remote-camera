import { open, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { join } from 'node:path';

const hash = text => createHash('sha256').update(text).digest('hex');
const id = value => typeof value === 'string' && /^[0-9]{1,30}$/.test(value) ? value : '';
const name = value => typeof value === 'string' ? value.replace(/[\p{Cc}]/gu, ' ').trim().slice(0, 160) : '';
const ip = value => typeof value === 'string' && !value.includes('%') && isIP(value) ? value : '';
const deviceId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : '';
const regions = ['cn', 'de', 'us', 'ru', 'sg', 'i2', 'local'];

function mac(value) {
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{12}|[a-f0-9]{2}([:-])(?:[a-f0-9]{2}\1){4}[a-f0-9]{2})$/i.test(value)) return '';
  return value.replace(/[:-]/g, '').toUpperCase().match(/../g).join(':');
}

async function readJson(file, maximum = 16384) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.size > maximum) return null;
    return JSON.parse(await handle.readFile('utf8'));
  } catch { return null; } finally { await handle?.close(); }
}

export async function readInventory(root) {
  const selected = await readJson(join(root, 'selection.json'));
  const credentials = await readJson(join(root, '.micam', 'credentials.json'));
  const rows = new Map();
  if (id(credentials?.userId) && ['cn', 'de', 'us', 'ru', 'sg', 'i2'].includes(credentials.region)) {
    const scope = hash(credentials.region + ':' + credentials.userId);
    const dir = join(root, 'device-inventory', scope);
    let files;
    try { files = await readdir(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; files = []; }
    for (const file of files.sort()) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const cached = await readJson(join(dir, file), 4 * 1024 * 1024);
      if (!Array.isArray(cached)) continue;
      for (const device of cached) {
        if (id(device?.id)) rows.set(device.id, {
          id: device.id, name: name(device.name), ip: ip(device.ip), mac: mac(device.mac),
        });
      }
    }
  }
  if (id(selected?.deviceId) && !rows.has(selected.deviceId)) {
    rows.set(selected.deviceId, { id: selected.deviceId, name: name(selected.name), ip: '', mac: '' });
  }
  return [...rows.values()];
}

/** Unified inventory is written by the running platform. This endpoint never discovers devices. */
export async function readUnifiedInventory(root) {
  const cache = await readJson(join(root, 'unified', 'inventory.json'), 4 * 1024 * 1024);
  if (!Array.isArray(cache)) return readInventory(root);
  const networkIdentity = device => {
    const id = deviceId(device?.deviceId), address = ip(device?.ip);
    return id && address && typeof device.model === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(device.model)
      ? JSON.stringify([id, device.model, address]) : '';
  };
  const cloudIdentities = new Set(cache.filter(device => device?.region !== 'local' && regions.includes(device?.region))
    .map(networkIdentity).filter(Boolean));
  const localIdentities = new Set(cache.filter(device => device?.region === 'local').map(networkIdentity).filter(Boolean));
  const legacyCredentials = await readJson(join(root, '.micam', 'credentials.json'));
  const legacyRows = cache.some(device => device?.accountId === 'legacy' && device.region === legacyCredentials?.region)
    ? new Map((await readInventory(root)).map(device => [device.id, device])) : new Map();
  const rows = new Map();
  for (const device of cache) {
    const id = deviceId(device?.deviceId);
    if (!id || !regions.includes(device.region)) continue;
    if (device.region === 'local' && cloudIdentities.has(networkIdentity(device))) continue;
    const key = JSON.stringify([device.region, device.homeOwner, device.homeId, id]);
    const old = device.accountId === 'legacy' && device.region === legacyCredentials?.region ? legacyRows.get(id) : undefined;
    rows.set(key, {
      id, name: name(device.name), region: device.region,
      homeName: name(device.homeName), ip: ip(device.ip) || old?.ip || '', mac: mac(device.mac) || old?.mac || '',
      ...(device.region !== 'local' && localIdentities.has(networkIdentity(device)) ? { localMatch: true } : {}),
    });
  }
  return [...rows.values()];
}
