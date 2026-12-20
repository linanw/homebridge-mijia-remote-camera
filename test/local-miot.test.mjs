import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalMiotProvider } from '../lib/local-miot.mjs';
import protocol from '../lib/local-miot-process.cjs';

const token = '12345678901234567890123456789012';
const fan = { ip: '192.0.2.2', token, name: 'Fan', deviceId: '1234', model: 'zhimi.fan.za5', kind: 'fan' };
const lamp = { ip: '192.0.2.3', token, name: 'Lamp', deviceId: '1235', model: 'yeelink.light.lamp1', kind: 'lamp' };

function fakeDevice(row, call) {
  return { id: 'miio:' + row.deviceId, miioModel: row.model, management: { info: async () => ({ model: row.model, mac: '00:11:22:33:44:55', token: 'never exposed' }) },
    call, destroy: async () => {} };
}

test('local fan MIoT verifies authenticated identity, routes model-specific vendor speed and verifies every accepted write', async () => {
  const state = new Map([['2:1', true], ['2:2', 2], ['6:8', 50]]);
  const calls = [];
  const connect = async options => {
    assert.equal(options.address, fan.ip);
    assert.equal(options.token, token);
    assert.equal(options.model, undefined);
    return fakeDevice(fan, async (method, rows, callOptions) => {
      calls.push([method, callOptions]);
      return rows.map(row => {
        assert.equal(row.did, fan.deviceId);
        const property = `${row.siid}:${row.piid}`;
        if (method === 'set_properties') { state.set(property, row.value); return { did: row.did, siid: row.siid, piid: row.piid, code: 0 }; }
        return { did: row.did, siid: row.siid, piid: row.piid, code: 0, value: state.get(property) };
      });
    });
  };
  const verified = await protocol.execute({ ...fan, operation: 'probe' }, connect);
  assert.deepEqual(verified, { deviceId: '1234', model: fan.model, ip: fan.ip, mac: '00:11:22:33:44:55', online: true });
  const changed = await protocol.execute({ ...fan, operation: 'write', properties: [{ siid: 6, piid: 8, value: 78 }] }, connect);
  assert.deepEqual(changed.properties, [{ siid: 6, piid: 8, code: 0, value: 78 }]);
  assert.equal(calls[1][0], 'set_properties');
  assert.equal(calls[1][1].retries, -1);
  assert.equal(calls[2][0], 'get_properties');
  await assert.rejects(protocol.execute({ ...fan, deviceId: '999', operation: 'write', properties: [{ siid: 2, piid: 1, value: false }] }, connect), { reason: 'identity_mismatch' });
  await assert.rejects(protocol.execute({ ...fan, operation: 'write', properties: [{ siid: 6, piid: 8, value: 0 }] }, connect), { reason: 'invalid_request' });
  assert.equal(calls.length, 3);
});

test('legacy Yeelight lamp maps MIoT power, brightness and Kelvin to authenticated legacy protocol with readback', async () => {
  const state = { power: 'on', bright: '57', ct: '4200' };
  const writes = [];
  const connect = async () => fakeDevice(lamp, async (method, args, options) => {
    if (method === 'get_prop') return args.map(name => state[name]);
    writes.push([method, args, options]);
    if (method === 'set_power') state.power = args[0];
    if (method === 'set_bright') state.bright = String(args[0]);
    if (method === 'set_ct_abx') state.ct = String(args[0]);
    return ['ok'];
  });
  const properties = [{ siid: 2, piid: 1 }, { siid: 2, piid: 2 }, { siid: 2, piid: 3 }];
  assert.deepEqual((await protocol.execute({ ...lamp, operation: 'read', properties }, connect)).properties,
    [true, 57, 4200].map((value, index) => ({ ...properties[index], code: 0, value })));
  const patch = [false, 71, 4700].map((value, index) => ({ ...properties[index], value }));
  assert.deepEqual((await protocol.execute({ ...lamp, operation: 'write', properties: patch }, connect)).properties,
    patch.map(row => ({ ...row, code: 0 })));
  assert.deepEqual(writes.map(([method, args, options]) => [method, args, options.retries]), [
    ['set_power', ['off', 'sudden', 0], -1], ['set_bright', [71, 'sudden', 0], -1], ['set_ct_abx', [4700, 'sudden', 0], -1],
  ]);
});

test('legacy import only accepts authorized matching old plugin entries, caches verified devices privately and preserves offline rows', async t => {
  const root = await mkdtemp(join(tmpdir(), 'local-mijia-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'config.json');
  await writeFile(file, JSON.stringify({ platforms: [{ platform: 'xiaomifan', devices: [fan, { ...fan, deviceId: '999', ip: '192.0.2.4' }] },
    { platform: 'unrelated', devices: [{ ...fan, ip: '192.0.2.5' }] }], accessories: [{ accessory: 'mi-led-desk-lamp', ...lamp, deviceId: undefined, model: undefined },
    { accessory: 'other', ...lamp, ip: '192.0.2.6' }] }), { mode: 0o600 });
  const client = new LocalMiotProvider({ storagePath: root });
  t.after(() => client.close());
  const calls = [];
  client.helper = async request => {
    calls.push(request);
    if (request.ip === '192.0.2.4') throw Error('unavailable');
    const row = request.kind === 'lamp' ? lamp : fan;
    if (request.operation === 'probe') return { deviceId: row.deviceId, model: row.model, ip: row.ip, online: true, mac: '00:11:22:33:44:55', token: 'omitted' };
    return { deviceId: row.deviceId, model: row.model, properties: request.properties.map(({ siid, piid }) => ({ siid, piid, code: 0, value: true })) };
  };
  const imported = await client.importConfiguredDevices(file);
  assert.equal(imported.failed, 1);
  assert.equal(imported.devices.length, 2);
  assert.equal(calls.length, 3);
  assert.equal(imported.devices[0].accountId, 'local');
  assert.equal(imported.devices[0].transport, 'lan');
  assert.equal(imported.devices[0].deviceId, fan.deviceId);
  assert.equal(imported.devices[1].model, lamp.model);
  assert.ok(!JSON.stringify(imported).includes(token));
  assert.ok(!JSON.stringify(imported).includes('omitted'));
  assert.equal((await stat(join(root, 'local-miot.json'))).mode & 0o777, 0o600);
  assert.ok((await readFile(join(root, 'local-miot.json'), 'utf8')).includes(token));
  assert.deepEqual(await client.readProperties(imported.devices[0], [{ siid: 2, piid: 1 }]), [{ siid: 2, piid: 1, code: 0, value: true }]);
  const before = calls.length;
  await assert.rejects(client.readProperties({ ...imported.devices[0], accountId: 'cloud' }, [{ siid: 2, piid: 1 }]), { reason: 'invalid_request' });
  assert.equal(calls.length, before);
  assert.equal((await client.readMetadata(imported.devices[0])).sourceWritable, false);
  await assert.rejects(client.writeMetadata(imported.devices[0], { name: 'New' }), { reason: 'metadata_unsupported' });
  client.helper = async () => { throw Error('offline'); };
  const offline = await client.discover();
  assert.equal(offline.failed, 2);
  assert.equal(offline.devices[0].online, false);
  assert.equal(offline.devices[0].ip, fan.ip);
  assert.equal(offline.devices[0].mac, '00:11:22:33:44:55');
  assert.equal((await client.inventory()).devices.length, 2);
});
