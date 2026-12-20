import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MijiaProvider, resolveSpecification } from '../lib/mijia-provider.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const binding = (region, account) => createHash('sha256').update(`${region}:${account}`).digest('hex');
const homes = [{ homeId: '9007199254740993123', homeOwner: '12', name: 'Home A', rooms: [{ id: '1', name: 'Office' }] },
  { homeId: '24', homeOwner: '13', name: 'Home B', rooms: [{ id: '1', name: 'Office' }], sourceWritable: false }];
const device = (home, extra = {}) => ({ ...home, deviceId: '9007199254740993125', model: 'dmaker.fan.p33', name: 'Fan', roomId: '1', online: true,
  ip: '192.0.2.1', mac: '00-11-22-33-44-55', privateField: 'not exposed', ...extra });

async function setup(t, profile, region, account) {
  const directory = await mkdtemp(join(tmpdir(), 'mijia-provider-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, '.micam'));
  const creds = account => writeFile(join(directory, '.micam', 'credentials.json'), JSON.stringify({ region, userId: account, serviceToken: 'fixture', ssecurity: 'fixture' }));
  await creds(account);
  const client = new MijiaProvider({ storagePath: directory, accountId: profile, region, javaPath: 'java', jarPath: 'fixture.jar' });
  t.after(() => client.close());
  return { client, directory, creds };
}

test('isolated profile discovery preserves exact IDs, independent homes and addresses from offline inventory', async t => {
  const { client, creds, directory } = await setup(t, 'office', 'cn', '12');
  const { client: other } = await setup(t, 'home', 'sg', '12');
  client.helper = async () => ({ binding: binding('cn', '12'), homes, devices: [device(homes[0]), device(homes[1], { model: 'yeelink.light.lamp1' })] });
  other.helper = async () => ({ binding: binding('sg', '12'), homes: [homes[0]], devices: [device(homes[0])] });
  const first = await client.discover();
  const second = await other.discover();
  assert.equal(first.devices.length, 2);
  assert.equal(first.devices[0].kind, 'fan');
  assert.equal(first.devices[1].kind, 'lamp');
  assert.equal(first.devices[0].deviceId, '9007199254740993125');
  assert.equal(first.devices[0].homeId, '9007199254740993123');
  assert.equal(first.devices[0].roomId, first.devices[1].roomId);
  assert.equal(first.devices[0].accountId, 'office');
  assert.equal(second.devices[0].accountId, 'home');
  assert.equal(second.devices[0].region, 'sg');
  assert.equal(first.devices[0].mac, '00:11:22:33:44:55');
  assert.equal(first.devices[0].privateField, undefined);
  assert.ok(!(await readFile(join(directory, 'mijia-inventory.json'), 'utf8')).includes('not exposed'));

  // A failed shared home retains its cached device, and an offline fan retains addresses.
  client.helper = async () => ({ binding: binding('cn', '12'), homes,
    devices: [device(homes[0], { online: false, ip: '', mac: '' })], failedHomes: [{ homeId: '24', homeOwner: '13', reason: 'home_request_failed' }] });
  const partial = await client.discover();
  assert.equal(partial.devices[0].ip, '192.0.2.1');
  assert.equal(partial.devices[1].online, false);
  assert.equal(partial.failedHomes[0].homeId, '24');
  client.helper = async () => { throw Error('failure'); };
  await assert.rejects(client.discover());
  assert.equal((await client.inventory()).devices.length, 2);
  assert.deepEqual(await client.status(), { region: 'cn', authenticated: true });
  await creds('999');
  assert.deepEqual(await client.inventory(), { homes: [], devices: [] });
  await assert.rejects(client.readProperties(first.devices[0], [{ siid: 2, piid: 1 }]), { reason: 'authentication_required' });
  assert.equal((await other.inventory()).devices.length, 1);
});

test('read/write commands are scoped to a discovered account, region, home, and model', async t => {
  const { client } = await setup(t, 'first', 'cn', '12');
  const calls = [];
  client.helper = async request => {
    calls.push(request);
    if (request.operation === 'discover') return { binding: binding('cn', '12'), homes, devices: [device(homes[0])] };
    return { properties: [{ siid: 2, piid: 1, code: 0, value: true }] };
  };
  const [fan] = (await client.discover()).devices;
  const property = [{ siid: 2, piid: 1 }];
  assert.deepEqual(await client.readProperties(fan, property), [{ ...property[0], code: 0, value: true }]);
  assert.deepEqual(await client.writeProperties(fan, [{ ...property[0], value: true }]), [{ ...property[0], code: 0, value: true }]);
  assert.equal(calls[2].binding, binding('cn', '12'));
  assert.equal(calls[2].homeOwner, fan.homeOwner);
  assert.equal(calls[2].homeId, fan.homeId);
  assert.equal(calls[2].deviceId, fan.deviceId);
  await assert.rejects(client.writeProperties({ ...fan, accountId: 'different' }, [{ ...property[0], value: true }]), { reason: 'invalid_request' });
  await assert.rejects(client.readProperties({ ...fan, homeId: '99' }, property), { reason: 'device_not_in_home' });
  await assert.rejects(client.readProperties({ ...fan, model: 'yeelink.light.lamp1' }, property), { reason: 'device_not_in_home' });
  assert.equal(calls.length, 3);
});

test('official specification resolves exact model and latest released revision, with private disk cache', async t => {
  const { directory } = await setup(t, 'first', 'cn', '12');
  const model = 'dmaker.fan.p33';
  const type = version => `urn:miot-spec-v2:device:fan:0000A005:dmaker-p33:${version}`;
  const response = value => new Response(JSON.stringify(value), { status: 200 });
  const requested = [];
  const fetcher = async url => {
    requested.push(url);
    if (url.includes('/instances?')) return response({ instances: [
      { model, type: type(1), version: 1, status: 'released' },
      { model, type: type(3), version: 3, status: 'released' },
      { model, type: type(4), version: 4, status: 'debug' },
    ] });
    assert.equal(new URL(url).searchParams.get('type'), type(3));
    return response({ type: type(3), services: [{ iid: 2, type: 'urn:miot-spec-v2:service:fan:00007808:dmaker-p33:3' }] });
  };
  const spec = await resolveSpecification(model, { storagePath: directory, fetcher });
  assert.equal(spec.type, type(3));
  assert.deepEqual(await resolveSpecification(model, { storagePath: directory, fetcher: () => { throw Error('offline'); } }), spec);
  assert.equal(requested.length, 2);
});

test('Java cloud discovery and property protocol retain exact IDs and mandatory readback',
  { skip: !existsSync(join(root, 'assets/micam.jar')) || spawnSync('javac', ['-version']).status !== 0 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'mijia-cloud-probe-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const cp = [join(root, 'assets/micam.jar'), join(root, 'backend/bridge.jar'), directory].join(':');
    const compiled = spawnSync('javac', ['--release', '21', '-cp', cp, '-d', directory, join(root, 'test/fixtures/MijiaCloudProbe.java')], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, compiled.stderr);
    const result = spawnSync('java', ['-cp', cp, 'mijia.bridge.MijiaCloudProbe'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  });
