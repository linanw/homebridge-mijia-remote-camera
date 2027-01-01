import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { getMiotCapabilities, createMiotAccessory } from '../lib/miot-accessory.mjs';

const require = createRequire(import.meta.url);
const entry = require.resolve('homebridge');
const { HomebridgeAPI } = await import(pathToFileURL(path.join(path.dirname(entry), 'api.js')));
const { deviceTypes } = await import(pathToFileURL(path.join(path.dirname(entry), 'matter/types.js')));
const type = (category, name) => 'urn:miot-spec-v2:' + category + ':' + name + ':00000001:test:1';
const property = (name, iid, extra = {}) => ({ type: type('property', name), iid, access: ['read', 'write'], format: 'bool', ...extra });
const specification = (kind, props) => ({ type: type('device', kind), services: [
  { type: type('service', kind), iid: 2, properties: [property('on', 1), ...props] },
] });
const fanSpec = specification('fan', [
  property('fan-level', 2, { format: 'uint8', 'value-list': [1, 2, 3, 4].map(value => ({ value })) }),
  property('horizontal-swing', 3),
]);
const lampSpec = specification('light', [
  property('brightness', 2, { format: 'uint8', 'value-range': [1, 100, 1], unit: 'percentage' }),
  property('color-temperature', 3, { format: 'uint16', 'value-range': [2700, 6500, 50], unit: 'kelvin' }),
]);
function providerFixture(values, device) {
  const writes = [];
  let offline = false;
  let rejectWrite = false;
  return {
    writes, values,
    set offline(value) { offline = value; },
    set rejectWrite(value) { rejectWrite = value; },
    async readProperties(selected, props) {
      assert.equal(selected.accountId, device.accountId);
      if (offline) throw new Error('offline');
      return props.map(prop => ({ ...prop, code: values.has(prop.piid) ? 0 : -1, value: values.get(prop.piid) }));
    },
    async writeProperties(selected, props) {
      assert.equal(selected.accountId, device.accountId);
      writes.push(...props);
      return props.map(prop => {
        if (rejectWrite) return { ...prop, code: -1 };
        values.set(prop.piid, prop.value);
        return { ...prop, code: 0 };
      });
    },
    async readMetadata() { return device; },
    async writeMetadata() {},
  };
}
test('capabilities use only standardized readable and writable properties', () => {
  const fan = getMiotCapabilities(fanSpec);
  assert.equal(fan.kind, 'fan');
  assert.equal(fan.speed.at(28), 1);
  assert.equal(fan.speed.percent(2), 50);
  assert.equal(fan.speed.percent(0), undefined);
  const fine = structuredClone(fanSpec);
  fine.services[0].properties.push(property('fan-level', 10, { format: 'uint8', 'value-range': [1, 100, 1] }));
  assert.equal(getMiotCapabilities(fine).speed.piid, 10);
  const lamp = getMiotCapabilities(lampSpec);
  assert.equal(lamp.temperature.at(250), 4000);
  assert.equal(lamp.temperature.mired(4000), 250);
  assert.equal(lamp.temperature.minMired, 154);
  assert.equal(lamp.temperature.maxMired, 370);
  const unsupported = specification('light', [property('brightness', 2, { access: ['read'] })]);
  assert.equal(getMiotCapabilities(unsupported).brightness, undefined);
  assert.equal(getMiotCapabilities(specification('switch', [])), undefined);
});
test('fan HAP commands and native Matter telemetry share confirmed state and stable identity', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'mijia-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const device = { id: '1000', model: 'unit.test.fan', name: 'Fan', accountId: 'secondary', region: 'cn', homeOwner: '2', homeId: '3', roomId: '4', rooms: [{ id: '4', name: 'Office' }] };
  const provider = providerFixture(new Map([[1, true], [2, 3], [3, false]]), device);
  const api = new HomebridgeAPI();
  let descriptor;
  const reports = new Map();
  const matter = {
    deviceTypes,
    async registerPlatformAccessories(_plugin, _platform, [endpoint]) {
      descriptor = endpoint;
      for (const [key, value] of Object.entries(endpoint.clusters)) reports.set(key, value);
    },
    async getAccessoryState(_, name) { return reports.get(name) || reports.get('4294048771'); },
    async updateAccessoryState(_, name, attrs) {
      reports.set(String(name), { ...reports.get(String(name)), ...attrs });
      if (name === 'fanControl' && attrs.percentSetting != null) {
        await descriptor.handlers.fanControl.fanModeChange({ fanMode: attrs.fanMode });
        await descriptor.handlers.fanControl.percentSettingChange({ percentSetting: attrs.percentSetting });
      }
    },
    async unregisterPlatformAccessories() {},
  };
  Object.defineProperty(api, 'matter', { value: matter });
  const identity = 'mijia-identity';
  const fan = createMiotAccessory({ device, spec: fanSpec, provider, api, log: {}, identity, storagePath: directory, pluginName: 'test', platformName: 'Test' });
  t.after(() => fan.close());
  await fan.refresh();
  const service = fan.hapAccessory.getService(api.hap.Service.Fanv2);
  const { RotationSpeed, Active, SwingMode } = api.hap.Characteristic;
  assert.equal(await service.getCharacteristic(RotationSpeed).handleGetRequest(), 75);
  assert.equal(await service.getCharacteristic(Active).handleGetRequest(), 1);
  await fan.registerMatter();
  assert.equal(descriptor.UUID, fan.hapAccessory.UUID);
  assert.equal((reports.get('matterDeskPluginMetadata') || reports.get('4294048771')).state.identity, identity);
  assert.equal((reports.get('matterDeskPluginMetadata') || reports.get('4294048771')).rooms[0].label, 'Office');
  assert.equal(reports.get('fanControl').percentCurrent, 75);
  await service.getCharacteristic(RotationSpeed).handleSetRequest(50);
  assert.equal(provider.values.get(2), 2);
  await service.getCharacteristic(SwingMode).handleSetRequest(1);
  assert.equal(provider.values.get(3), true);
  await descriptor.handlers.fanControl.percentSettingChange({ percentSetting: 100 });
  assert.equal(provider.values.get(2), 4);
  provider.values.set(2, 1);
  await fan.refresh();
  assert.equal(reports.get('fanControl').percentCurrent, 25);
  assert.equal(provider.writes.length, 3, 'reported changes never write to Xiaomi');
  provider.offline = true;
  await fan.refresh();
  assert.equal(reports.get('bridgedDeviceBasicInformation').reachable, false);
  await assert.rejects(service.getCharacteristic(Active).handleGetRequest());
});
test('lamp in another account uses verified brightness and temperature properties', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'mijia-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const device = { id: '1001', name: 'Desk lamp', model: 'unit.test.light', accountId: 'primary', region: 'de', homeOwner: '5', homeId: '6' };
  const provider = providerFixture(new Map([[1, true], [2, 50], [3, 4000]]), device);
  const api = new HomebridgeAPI();
  const light = createMiotAccessory({ device, spec: lampSpec, provider, api, log: {}, identity: 'lamp-identity', storagePath: directory });
  t.after(() => light.close());
  await light.refresh();
  const service = light.hapAccessory.getService(api.hap.Service.Lightbulb);
  const { Brightness, ColorTemperature, On } = api.hap.Characteristic;
  assert.equal(await service.getCharacteristic(ColorTemperature).handleGetRequest(), 250);
  await service.getCharacteristic(ColorTemperature).handleSetRequest(200);
  assert.equal(provider.values.get(3), 5000);
  await service.getCharacteristic(Brightness).handleSetRequest(75);
  assert.equal(provider.values.get(2), 75);
  provider.rejectWrite = true;
  await assert.rejects(service.getCharacteristic(On).handleSetRequest(false));
  assert.equal(await service.getCharacteristic(On).handleGetRequest(), true);
  provider.rejectWrite = false;
  await service.getCharacteristic(Brightness).handleSetRequest(0);
  assert.equal(provider.values.get(1), false);
  assert.equal(light.kind, 'light');
});

test('HAP lamp reads answer within the protocol deadline while a shared refresh is pending', { timeout: 2000 }, async t => {
  const device = { id: '1001', name: 'Desk lamp', model: 'fixture.light' };
  const values = new Map([[1, true], [2, 50], [3, 4000]]);
  const provider = providerFixture(values, device);
  const api = new HomebridgeAPI();
  const spec = structuredClone(lampSpec);
  spec.services[0].properties[2]['value-range'] = [2700, 7500, 50];
  const lamp = createMiotAccessory({ device, spec, provider, api, identity: 'lamp-identity' });
  let hold = Promise.withResolvers();
  const readProperties = provider.readProperties;
  let reads = 0;
  provider.readProperties = async (...args) => {
    reads++;
    await hold.promise;
    return readProperties(...args);
  };
  t.after(async () => {
    hold.resolve();
    await lamp.close();
  });

  const hap = lamp.hapAccessory._associatedHAPAccessory;
  const { Accessory, HAPStatus, Service, Characteristic } = api.hap;
  const { TIMEOUT_WARNING, TIMEOUT_AFTER_WARNING } = Accessory;
  Accessory.TIMEOUT_WARNING = 20;
  Accessory.TIMEOUT_AFTER_WARNING = 30;
  t.after(() => {
    Accessory.TIMEOUT_WARNING = TIMEOUT_WARNING;
    Accessory.TIMEOUT_AFTER_WARNING = TIMEOUT_AFTER_WARNING;
  });
  hap.aid = 1;
  const service = lamp.hapAccessory.getService(Service.Lightbulb);
  const ids = [Characteristic.On, Characteristic.Brightness, Characteristic.ColorTemperature].map((type, index) => {
    const iid = index + 2;
    service.getCharacteristic(type).iid = iid;
    return { aid: 1, iid };
  });
  const warnings = [];
  hap.on('characteristic-warning', warning => warnings.push(warning.type));

  async function readBatch() {
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => reject(new Error('HAP request did not finish')), 500);
    hap.handleGetCharacteristics({}, { ids }, (error, response) => error ? reject(error) : resolve(response.characteristics));
    try { return (await promise).sort((a, b) => a.iid - b.iid); }
    finally { clearTimeout(timer); }
  }

  assert.deepEqual((await readBatch()).map(item => item.status), Array(3).fill(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
  hold.resolve();
  await lamp.refresh();
  assert.equal(reads, 1, 'cold HAP reads and polling share the same provider query');

  const staleTime = Date.now() + 16000;
  t.mock.method(Date, 'now', () => staleTime);
  hold = Promise.withResolvers();
  assert.deepEqual((await readBatch()).map(item => item.value), [1, 50, 250]);
  assert.equal(reads, 2, 'the stale batch starts one provider query');
  assert.deepEqual((await readBatch()).map(item => item.value), [1, 50, 250]);
  assert.equal(reads, 2, 'pending refreshes do not accumulate in the device queue');
  assert.deepEqual(warnings, []);

  values.set(2, 70);
  hold.resolve();
  await lamp.refresh();
  assert.deepEqual((await readBatch()).map(item => item.value), [1, 70, 250]);
});

test('Homebridge native Matter server registers fan, dimmable and color-temperature lights with metadata', { timeout: 25000 }, async t => {
  const directory = await mkdtemp(path.join(process.cwd(), '.mijia-native-'));
  const { MatterServer } = await import(pathToFileURL(path.join(path.dirname(entry), 'matter/server.js')));
  const server = new MatterServer({ uniqueId: 'aabbccddeeff', storagePath: directory, deferOnline: true, networkInterfaces: ['lo'] });
  const api = new HomebridgeAPI();
  Object.defineProperty(api, 'matter', { value: {
    deviceTypes,
    registerPlatformAccessories: server.registerPlatformAccessories.bind(server),
    getAccessoryState: server.getAccessoryState.bind(server),
    updateAccessoryState: server.updateAccessoryState.bind(server),
    unregisterPlatformAccessories: server.unregisterPlatformAccessories.bind(server),
  } });
  const adapters = [];
  try {
    await server.start();
    for (const [i, spec, props] of [
      [1, fanSpec, new Map([[1, true], [2, 3], [3, false]])],
      [2, lampSpec, new Map([[1, true], [2, 60], [3, 4000]])],
      [3, specification('light', [property('brightness', 2, { format: 'uint8', 'value-range': [1, 100, 1] })]), new Map([[1, true], [2, 60]])],
    ]) {
      const device = { id: String(i), name: 'Device ' + i, model: 'fixture.' + i, accountId: 'account-' + i, region: 'cn',
        homeId: String(i), homeOwner: String(i), roomId: '3', rooms: [{ id: '3', name: 'Room ' + i }] };
      const provider = providerFixture(props, device);
      const adapter = createMiotAccessory({ device, spec, provider, api, log: {}, identity: 'mijia-device-' + i, storagePath: directory, pluginName: 'test', platformName: 'Test' });
      adapters.push(adapter);
      await adapter.refresh();
      await adapter.registerMatter();
      const uuid = adapter.hapAccessory.UUID;
      assert.equal(server.getAccessoryState(uuid, 'matterDeskPluginMetadata').state.identity, 'mijia-device-' + i);
      assert.equal(server.getAccessoryState(uuid, 'bridgedDeviceBasicInformation').reachable, true);
      if (i === 1) {
        assert.equal(server.getAccessoryState(uuid, 'fanControl').percentCurrent, 75);
        props.set(2, 4);
        await adapter.refresh();
        assert.equal(server.getAccessoryState(uuid, 'fanControl').percentCurrent, 100);
      } else {
        assert.equal(server.getAccessoryState(uuid, 'levelControl').currentLevel, 152);
        if (i === 2) assert.equal(server.getAccessoryState(uuid, 'colorControl').colorTemperatureMireds, 250);
        else assert.equal(server.getAccessoryState(uuid, 'colorControl'), undefined);
      }
      assert.equal(provider.writes.length, 0);
      if (i === 1) {
        await server.updateAccessoryState(uuid, 'fanControl', { percentSetting: 50 });
        assert.equal(props.get(2), 2, 'native fan attribute write reaches provider');
      } else {
        await server.triggerCommand(uuid, 'levelControl', 'moveToLevel', { level: 127, transitionTime: 0, optionsMask: { executeIfOff: true }, optionsOverride: { executeIfOff: true } });
        assert.equal(props.get(2), 50);
        await server.triggerCommand(uuid, 'onOff', 'off');
        assert.equal(props.get(1), false);
      }
    }
  } finally {
    await Promise.allSettled(adapters.map(adapter => adapter.close()));
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Smartmi Standing Fan 3 retains its catalogued 100-level speed and optional HAP controls', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'mijia-za5-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // Public zhimi.fan.za5 MIoT v4 catalogue coordinates (standard properties
  // and the vendor speed-level already used by the legacy fan plugin).
  const spec = {
    type: 'urn:miot-spec-v2:device:fan:0000A005:zhimi-za5:4',
    services: [
      { ...fanSpec.services[0], properties: [...fanSpec.services[0].properties, property('mode', 7, {
        format: 'uint8', 'value-list': [{ value: 0, description: 'Natural Wind' }, { value: 1, description: 'Straight Wind' }],
      }), property('anion', 11)] },
      { iid: 3, type: type('service', 'physical-controls-locked'), properties: [property('physical-controls-locked', 1)] },
      { iid: 4, type: type('service', 'indicator-light'), properties: [property('brightness', 3, { format: 'uint8', 'value-range': [0, 100, 1], unit: 'percentage' })] },
      { iid: 5, type: type('service', 'alarm'), properties: [property('alarm', 1)] },
      { iid: 6, type: 'urn:zhimi-spec:service:custom-service:00007801:zhimi-za5:1', properties: [
        { iid: 8, type: 'urn:zhimi-spec:property:speed-level:00000008:zhimi-za5:1', format: 'uint8', access: ['read', 'write'], 'value-range': [1, 100, 1] },
      ] },
      { iid: 7, type: type('service', 'environment'), properties: [
        property('temperature', 7, { access: ['read'], format: 'float', unit: 'celsius', 'value-range': [-30, 100, 0.1] }),
        property('relative-humidity', 1, { access: ['read'], format: 'uint8', unit: 'percentage', 'value-range': [0, 100, 1] }),
      ] },
    ],
  };
  const capabilities = getMiotCapabilities(spec);
  assert.deepEqual([capabilities.speed.siid, capabilities.speed.piid, capabilities.speed.levels], [6, 8, 100]);
  assert.deepEqual([capabilities.fallbackSpeed.siid, capabilities.fallbackSpeed.piid], [2, 2]);
  const values = new Map(Object.entries({
    '2:1': true, '2:2': 2, '2:3': false, '2:7': 1, '2:11': false,
    '3:1': false, '4:3': 75, '5:1': false, '6:8': 42, '7:7': 22.5, '7:1': 40,
  }));
  const key = ({ siid, piid }) => siid + ':' + piid;
  const provider = {
    async readProperties(_, props) {
      return props.map(prop => ({ ...prop, code: values.has(key(prop)) ? 0 : -1, value: values.get(key(prop)) }));
    },
    async writeProperties(_, props) {
      return props.map(prop => { values.set(key(prop), prop.value); return { ...prop, code: 0 }; });
    },
  };
  const api = new HomebridgeAPI();
  const device = { id: 'za5-fixture', model: 'zhimi.fan.za5', name: 'Standing Fan' };
  const adapter = createMiotAccessory({ device, spec, provider, api, log: {}, identity: 'za5-identity', storagePath: directory });
  t.after(() => adapter.close());
  await adapter.refresh();
  const { Service: S, Characteristic: C } = api.hap;
  const fan = adapter.hapAccessory.getService(S.Fanv2);
  assert.equal(await fan.getCharacteristic(C.RotationSpeed).handleGetRequest(), 42);
  await fan.getCharacteristic(C.RotationSpeed).handleSetRequest(73);
  assert.equal(values.get('6:8'), 73);
  assert.equal(values.get('2:2'), 2);
  await fan.getCharacteristic(C.LockPhysicalControls).handleSetRequest(1);
  assert.equal(values.get('3:1'), true);
  const natural = adapter.hapAccessory.getServiceById(S.Switch, 'mijia-natural-wind');
  await natural.getCharacteristic(C.On).handleSetRequest(true);
  assert.equal(values.get('2:7'), 0);
  const indicator = adapter.hapAccessory.getServiceById(S.Lightbulb, 'mijia-indicator');
  await indicator.getCharacteristic(C.Brightness).handleSetRequest(25);
  assert.equal(values.get('4:3'), 25);
  const temp = adapter.hapAccessory.getServiceById(S.TemperatureSensor, 'mijia-ambient-temperature');
  assert.equal(await temp.getCharacteristic(C.CurrentTemperature).handleGetRequest(), 22.5);
  const humidity = adapter.hapAccessory.getServiceById(S.HumiditySensor, 'mijia-humidity');
  assert.equal(await humidity.getCharacteristic(C.CurrentRelativeHumidity).handleGetRequest(), 40);
  values.delete('6:8');
  await adapter.refresh();
  assert.equal(await fan.getCharacteristic(C.RotationSpeed).handleGetRequest(), 50);
  await fan.getCharacteristic(C.RotationSpeed).handleSetRequest(100);
  assert.equal(values.get('2:2'), 4);
  assert.equal(values.has('6:8'), false);
});
