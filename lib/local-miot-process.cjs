'use strict';

const { isIP } = require('node:net');
const FANS = new Set(['zhimi.fan.za5']);
const LAMPS = new Set(['yeelink.light.lamp1']);
const isBool = value => typeof value === 'boolean';
const int = (min, max) => value => Number.isInteger(value) && value >= min && value <= max;
const real = (min, max) => value => Number.isFinite(value) && value >= min && value <= max;
const didValid = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,9})$/.test(value) && Number(value) > 0 && Number(value) <= 0xffffffff;
const mac = value => typeof value === 'string' && /^(?:[a-f\d]{12}|[a-f\d]{2}([:-])(?:[a-f\d]{2}\1){4}[a-f\d]{2})$/i.test(value)
  ? value.replace(/[:-]/g, '').toUpperCase().match(/../g).join(':') : '';
const validAddress = value => typeof value === 'string' && isIP(value) === 4 && Number(value.split('.')[0]) > 0
  && Number(value.split('.')[0]) < 224 && !value.startsWith('127.');
const tokenValid = value => typeof value === 'string' && /^[a-f\d]{32}$/i.test(value) && !/^0{32}$/.test(value);
const fail = reason => Object.assign(new Error(reason), { reason });
const FAN_PROPERTIES = new Map([
  ['2:1', { valid: isBool, write: true }], ['2:2', { valid: int(1, 4), write: true }],
  ['2:3', { valid: isBool, write: true }], ['2:7', { valid: int(0, 1), write: true }],
  ['2:11', { valid: isBool, write: true }], ['3:1', { valid: isBool, write: true }],
  ['4:3', { valid: int(0, 100), write: true }], ['5:1', { valid: isBool, write: true }],
  ['6:8', { valid: int(1, 100), write: true }], ['7:1', { valid: int(0, 100), write: false }],
  ['7:7', { valid: real(-30, 100), write: false }],
]);
const LAMP_PROPERTIES = new Map([
  ['2:1', { valid: isBool, write: true, name: 'power', method: 'set_power', encode: value => value ? 'on' : 'off',
    decode: value => value === 'on' ? true : value === 'off' ? false : undefined }],
  ['2:2', { valid: int(1, 100), write: true, name: 'bright', method: 'set_bright', encode: value => value, decode: number }],
  ['2:3', { valid: int(2700, 6500), write: true, name: 'ct', method: 'set_ct_abx', encode: value => value, decode: number }],
]);
function number(value) { return typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : undefined; }
const key = ({ siid, piid }) => `${siid}:${piid}`;

function selectedProperties(model, rows, write) {
  const supported = FANS.has(model) ? FAN_PROPERTIES : LAMP_PROPERTIES;
  if (!Array.isArray(rows) || !rows.length || rows.length > 16) throw fail('invalid_request');
  const ids = new Set();
  return rows.map(row => {
    if (!row || !Number.isInteger(row.siid) || !Number.isInteger(row.piid)) throw fail('invalid_request');
    const id = key(row), definition = supported.get(id);
    if (!definition || ids.has(id) || write && (!definition.write || !definition.valid(row.value))) throw fail('invalid_request');
    ids.add(id);
    return { siid: row.siid, piid: row.piid, definition, ...(write ? { value: row.value } : {}) };
  });
}

async function readMiot(device, did, rows) {
  const response = await device.call('get_properties', rows.map(({ siid, piid }) => ({ did, siid, piid })), { retries: 1 });
  if (!Array.isArray(response) || response.length !== rows.length) throw fail('property_response_invalid');
  const result = new Map();
  for (const row of response) {
    const wanted = row && rows.find(value => key(value) === key(row));
    if (!wanted || String(row.did) !== did || result.has(key(row)) || !Number.isInteger(row.code)) throw fail('property_response_invalid');
    const status = row.code === 0 && !wanted.definition.valid(row.value) ? -1 : row.code;
    result.set(key(row), { siid: wanted.siid, piid: wanted.piid, code: status, ...(status === 0 ? { value: row.value } : {}) });
  }
  return rows.map(row => result.get(key(row)));
}

async function writeMiot(device, did, rows) {
  // miio defaults to retrying timed-out writes unless a negative retry count is supplied.
  // A mutation is sent once. A successful response is independently read back.
  const response = await device.call('set_properties', rows.map(({ siid, piid, value }) => ({ did, siid, piid, value })), { retries: -1 });
  if (!Array.isArray(response) || response.length !== rows.length) throw fail('property_response_invalid');
  const result = new Map();
  for (const row of response) {
    if (!row || !rows.some(value => key(value) === key(row)) || String(row.did) !== did || result.has(key(row)) || !Number.isInteger(row.code)) throw fail('property_response_invalid');
    result.set(key(row), { siid: row.siid, piid: row.piid, code: row.code });
  }
  const accepted = rows.filter(row => result.get(key(row)).code === 0);
  if (accepted.length) for (const row of await readMiot(device, did, accepted)) result.set(key(row), row);
  return rows.map(row => result.get(key(row)));
}

async function readLamp(device, rows) {
  const values = await device.call('get_prop', rows.map(row => row.definition.name), { retries: 1 });
  if (!Array.isArray(values) || values.length !== rows.length) throw fail('property_response_invalid');
  return rows.map(({ siid, piid, definition }, index) => {
    const value = definition.decode(values[index]);
    return { siid, piid, code: definition.valid(value) ? 0 : -1, ...(definition.valid(value) ? { value } : {}) };
  });
}

async function writeLamp(device, rows) {
  const result = [];
  for (const row of rows) {
    const response = await device.call(row.definition.method, [row.definition.encode(row.value), 'sudden', 0], { retries: -1 });
    const accepted = Array.isArray(response) && response.length === 1 && response[0] === 'ok';
    result.push(accepted ? (await readLamp(device, [row]))[0] : { siid: row.siid, piid: row.piid, code: -1 });
  }
  return result;
}

/** Single explicitly addressed, authenticated miIO transaction. */
async function execute(request, connect = options => require('miio-lite').device(options)) {
  const { operation, ip, token, deviceId, model, kind } = request || {};
  if (!['probe', 'read', 'write'].includes(operation) || !validAddress(ip) || !tokenValid(token) || !['fan', 'lamp'].includes(kind)
    || deviceId !== undefined && !didValid(deviceId) || model !== undefined && !(kind === 'fan' ? FANS : LAMPS).has(model)) throw fail('invalid_request');
  let device;
  try {
    // Pass the token on a private subprocess input pipe, then to the authenticated
    // library. Never pass a caller-specified model hint to miio's handshake.
    device = await connect({ address: ip, token });
    const info = await device.management.info();
    const actualModel = device.miioModel;
    const did = typeof device.id === 'string' && device.id.startsWith('miio:') ? device.id.slice(5) : '';
    if (!didValid(did) || info?.model !== actualModel || !(kind === 'fan' ? FANS : LAMPS).has(actualModel)
      || deviceId !== undefined && did !== deviceId || model !== undefined && actualModel !== model) throw fail('identity_mismatch');
    const identity = { deviceId: did, model: actualModel, ip, mac: mac(info.mac) };
    if (operation === 'probe') {
      const rows = selectedProperties(actualModel, [{ siid: 2, piid: 1 }], false);
      const values = await (kind === 'fan' ? readMiot(device, did, rows) : readLamp(device, rows));
      if (values[0]?.code !== 0) throw fail('device_unavailable');
      return { ...identity, online: true };
    }
    // Reads/writes always require an imported, previously verified identity.
    if (did !== deviceId || actualModel !== model) throw fail('identity_mismatch');
    const write = operation === 'write';
    const rows = selectedProperties(actualModel, request.properties, write);
    const properties = kind === 'fan'
      ? await (write ? writeMiot(device, did, rows) : readMiot(device, did, rows))
      : await (write ? writeLamp(device, rows) : readLamp(device, rows));
    return { ...identity, properties };
  } catch (error) { throw error?.reason ? error : fail('device_unavailable'); }
  finally { try { await device?.destroy(); } catch { /* The subprocess exits, closing the UDP socket. */ } }
}

module.exports = { execute, validAddress, tokenValid, didValid };

if (require.main === module) {
  const emit = value => process.stdout.write(JSON.stringify(value) + '\n', () => process.exit(value.success ? 0 : 7));
  (async () => {
    try {
      let bytes = 0;
      const chunks = [];
      for await (const chunk of process.stdin) {
        bytes += chunk.length;
        if (bytes > 32768) throw fail('invalid_request');
        chunks.push(chunk);
      }
      let request;
      const buffer = Buffer.concat(chunks);
      try { request = JSON.parse(buffer.toString('utf8')); }
      finally { buffer.fill(0); chunks.forEach(chunk => chunk.fill(0)); }
      const result = await execute(request);
      emit({ success: true, ...result });
    } catch (error) { emit({ success: false, reason: ['invalid_request', 'identity_mismatch', 'property_response_invalid'].includes(error?.reason) ? error.reason : 'device_unavailable' }); }
  })();
}
