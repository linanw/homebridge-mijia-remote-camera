import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';

export const REGIONS = new Set(['cn', 'sg', 'de', 'us', 'ru', 'i2']);
export const fail = reason => Object.assign(new Error(reason), { reason });
export const hash = value => createHash('sha256').update(value).digest('hex');
const numeric = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,29})$/.test(value);
const did = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(value);
const profileId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const modelPattern = /^[A-Za-z0-9_.-]{1,128}$/;
export const label = (value, fallback = '') => typeof value === 'string'
  ? value.replace(/[\p{Cc}]/gu, ' ').trim().slice(0, 160) || fallback : fallback;

export function readPrivate(file, fallback = null, maximum = 4 * 1024 * 1024) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maximum) return fallback;
    return JSON.parse(readFileSync(fd, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return fallback;
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function writePrivate(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } finally { try { unlinkSync(temporary); } catch {} }
}

export function normalizeProfile(value) {
  if (!profileId(value?.id) || value.id === 'local' || !REGIONS.has(value.region)) throw fail('invalid_request');
  return { id: value.id, label: label(value.label, value.id), region: value.region };
}

export function kindForModel(model) {
  const type = typeof model === 'string' ? model.split('.')[1] : '';
  if (type === 'camera') return 'camera';
  if (type === 'fan') return 'fan';
  if (['light', 'lamp'].includes(type)) return 'lamp';
  return 'unsupported';
}

export function normalizeDevice(value, profile) {
  if (value?.transport === 'lan') {
    if (value.accountId !== 'local' || (value.region !== undefined && value.region !== 'local')
      || value.homeId !== '0' || value.homeOwner !== '0' || !did(value.deviceId)
      || !modelPattern.test(value.model || '') || !['fan', 'lamp'].includes(value.kind)
      || kindForModel(value.model) !== value.kind) throw fail('invalid_request');
    return { accountId: 'local', region: 'local', transport: 'lan', homeId: '0', homeOwner: '0',
      deviceId: value.deviceId, model: value.model, kind: value.kind, name: label(value.name, value.model) };
  }
  if (!profile || value?.accountId !== profile.id || !did(value.deviceId)
    || !numeric(value.homeId) || !numeric(value.homeOwner) || !modelPattern.test(value.model || '')
    || (value.region !== undefined && value.region !== profile.region)) throw fail('invalid_request');
  const detected = kindForModel(value.model);
  const kind = value.kind || detected;
  if (!['camera', 'fan', 'lamp'].includes(kind) || (detected !== 'unsupported' && detected !== kind)
    || (kind === 'camera' && !numeric(value.deviceId))) throw fail('invalid_request');
  const device = { accountId: profile.id, region: profile.region,
    deviceId: value.deviceId, homeId: value.homeId, homeOwner: value.homeOwner,
    model: value.model, name: label(value.name, value.model), kind };
  if (kind === 'camera') {
    if (!Number.isInteger(value.matterPort) || value.matterPort < 1024 || value.matterPort > 65535) throw fail('invalid_request');
    device.matterPort = value.matterPort;
    for (const field of ['enableMatter', 'enableAudio', 'enableTalkback', 'enableNightVision', 'enablePtzSwitches']) {
      if (typeof value[field] === 'boolean') device[field] = value[field];
    }
  }
  return device;
}

/** Physical identity survives account and household changes; a separate region is a separate device namespace. */
export const physicalKey = device => device.region + ':' + device.deviceId;
export const accessoryIdentity = device => 'mijia-' + hash(physicalKey(device)).slice(0, 48);

export function publicInventoryRow(value) {
  const deviceId = value?.deviceId ?? value?.id;
  const lan = value?.accountId === 'local' && value.region === 'local';
  if (!did(deviceId) || !profileId(value.accountId) || !(REGIONS.has(value.region) || lan)) return null;
  const mac = typeof value.mac === 'string' && /^(?:[a-f0-9]{12}|[a-f0-9]{2}([:-])(?:[a-f0-9]{2}\1){4}[a-f0-9]{2})$/i.test(value.mac)
    ? value.mac.replace(/[:-]/g, '').toUpperCase().match(/../g).join(':') : '';
  return { accountId: value.accountId, deviceId, region: value.region, ...(lan ? { transport: 'lan' } : {}), name: label(value.name),
    model: modelPattern.test(value.model || '') ? value.model : '',
    kind: ['camera', 'fan', 'lamp'].includes(value.kind) ? value.kind : kindForModel(value.model),
    homeId: numeric(value.homeId) ? value.homeId : '', homeOwner: numeric(value.homeOwner) ? value.homeOwner : '',
    homeName: label(value.homeName), roomId: numeric(value.roomId) ? value.roomId : '', roomName: label(value.roomName),
    ip: typeof value.ip === 'string' && !value.ip.includes('%') && isIP(value.ip) ? value.ip : '', mac,
    online: typeof value.online === 'boolean' ? value.online : null,
    sourceWritable: value.sourceWritable === true };
}
