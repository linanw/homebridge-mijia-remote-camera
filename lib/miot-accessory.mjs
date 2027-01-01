import { createHash } from 'node:crypto';
import { getMiotCapabilities } from './miot-capabilities.mjs';
import { retireMetadata } from './matterdesk/metadata.mjs';

export { getMiotCapabilities };

const NAMESPACE = 'mijia';
const STATE_MAX_AGE_MS = 15000;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function label(value, limit, fallback = 'Mijia') {
  let output = '';
  for (const character of String(value || fallback).replace(/[\p{Cc}\p{Cs}]/gu, ' ').trim()) {
    if (Buffer.byteLength(output + character) > limit) break;
    output += character;
  }
  return output || fallback;
}
function keyForRoom(home, id) { return 'r-' + hash([home, String(id)]); }
function scopeOfDevice(device) {
  return hash([device.region, String(device.homeOwner), String(device.homeId)]);
}
const routeKey = device => hash([scopeOfDevice(device), device.accountId, device.profileId]);
function metadataSnapshot(device, row = device) {
  const home = scopeOfDevice(device);
  const current = row.roomId == null ? undefined : String(row.roomId);
  const sourceRooms = Array.isArray(row.rooms) ? [...row.rooms] : [];
  if (current && row.roomName && !sourceRooms.some(room => String(room.id) === current)) {
    sourceRooms.push({ id: current, name: row.roomName });
  }
  const rooms = [];
  for (const room of sourceRooms) {
    if (room?.id == null || !room.name) continue;
    const key = keyForRoom(home, room.id);
    if (!rooms.some(item => item.key === key)) rooms.push({ key, label: label(room.name, 160) });
  }
  const currentKey = current && keyForRoom(home, current);
  const visible = rooms.slice(0, 256);
  if (currentKey && !visible.some(room => room.key === currentKey)) {
    const item = rooms.find(room => room.key === currentKey);
    if (item) visible[255] = item;
  }
  return {
    name: label(row.name || device.name, 160), home, rooms: visible,
    roomKey: visible.some(room => room.key === currentKey) ? currentKey : '',
    caps: { name: row.sourceWritable === true, roomKey: row.sourceWritable === true && visible.length > 0 },
  };
}

/** One MIoT device. HAP and Matter commands share the same serialized provider path. */
export function createMiotAccessory({
  device, spec, provider, api, log, accessory, identity, storagePath,
  pluginName, platformName,
}) {
  const capabilities = getMiotCapabilities(spec);
  if (!capabilities || typeof identity !== 'string' || !/^[-\w]{1,96}$/.test(identity)) throw new Error('Unsupported MIoT device');
  const { kind, power, swing, speed, fallbackSpeed, mode, childLock, anion, indicatorBrightness, indicatorOn, buzzer,
    ambientTemperature, humidity, brightness, temperature } = capabilities;
  const properties = Object.values(capabilities).filter(value => typeof value === 'object' && value);
  const { Characteristic: C, Service: S, Categories } = api.hap;
  const serviceType = kind === 'fan' ? S.Fanv2 : S.Lightbulb;
  const name = label(device.name, 64);
  const uuid = accessory?.UUID || api.hap.uuid.generate('mijia:' + identity);
  const hapAccessory = accessory || new api.platformAccessory(name, uuid, kind === 'fan' ? Categories.FAN : Categories.LIGHTBULB);
  const service = hapAccessory.getService(serviceType) || hapAccessory.addService(serviceType, name);
  const info = hapAccessory.getService(S.AccessoryInformation);
  info?.setCharacteristic(C.Manufacturer, 'Xiaomi')
    .setCharacteristic(C.Model, label(device.model, 64))
    .setCharacteristic(C.SerialNumber, label(String(device.deviceId ?? device.id), 64));
  const states = new Map();
  let reachable = false;
  let lastRead = 0;
  let closed = false;
  let tail = Promise.resolve();
  let refreshInFlight;
  let reportTail = Promise.resolve();
  let endpoint;
  let endpointRegistered = false;
  let metadata;
  let lastMetadata;
  let lastMetadataAttempt = 0;
  let inRegistration;
  let matterReady = false;
  let lastMatterReport;
  let reportingFan = false;

  function assertOpen() {
    if (closed) throw new Error('MIoT device retired');
  }

  function enqueue(work) {
    const result = tail.then(() => { assertOpen(); return work(); });
    tail = result.catch(() => {});
    return result;
  }

  function get(property) {
    if (!reachable || !states.has(property)) throw new Error('MIoT device state unavailable');
    return states.get(property);
  }

  function valid(property, value) {
    return property.format === 'bool' ? typeof value === 'boolean' : property.accepts?.(value) === true;
  }

  function apply(rows) {
    for (const property of properties) {
      const row = Array.isArray(rows) && rows.find(item => item.siid === property.siid && item.piid === property.piid);
      if (row?.code === 0 && valid(property, row.value)) states.set(property, row.value);
      else states.delete(property);
    }
    reachable = states.has(power);
    lastRead = Date.now();
    for (const [target, characteristic, getter] of readings) {
      try { target.updateCharacteristic(characteristic, getter()); }
      catch { /* HAP getter will return a communication failure for unknown values. */ }
    }
  }

  async function read() {
    try {
      const rows = await provider.readProperties(device, properties.map(({ siid, piid }) => ({ siid, piid })));
      assertOpen();
      apply(rows);
    } catch {
      apply([]);
    }
  }

  async function write(property, value) {
    if (!property || !valid(property, value)) throw new Error('Unsupported MIoT property value');
    const rows = await provider.writeProperties(device, [{ siid: property.siid, piid: property.piid, value }]);
    const result = rows?.find(item => item.siid === property.siid && item.piid === property.piid);
    if (result?.code !== 0 || result.value !== value) throw new Error('MIoT device did not confirm the change');
  }

  async function writeChanged(property, value) {
    if (states.get(property) !== value) await write(property, value);
  }

  const range = (value, min, max) => {
    if (!Number.isFinite(value) || value < min || value > max) throw new Error('MIoT value out of range');
    return value;
  };

  async function command(work) {
    // Every command is checked against fresh state, and read back even if a
    // multiple-property operation only partially succeeds.
    try {
      return await enqueue(async () => {
        if (!reachable || Date.now() - lastRead > STATE_MAX_AGE_MS) await read();
        if (!reachable) throw new Error('MIoT device unavailable');
        try { await work(); }
        finally { await read(); }
      });
    } finally {
      // Matter command handlers must release the native endpoint transaction
      // before issuing a report back to it.
      lastMatterReport = undefined;
      setImmediate(() => { void reportMatter(); });
    }
  }

  const setPower = value => command(() => writeChanged(power, Boolean(value)));
  const availableSpeed = () => speed && states.has(speed) ? speed : fallbackSpeed && states.has(fallbackSpeed) ? fallbackSpeed : undefined;
  const setSpeed = value => command(async () => {
    const percent = range(value, 0, 100);
    if (!percent) return writeChanged(power, false);
    if (!speed && percent !== 100) throw new Error('Variable speed is unavailable');
    let selectedSpeed = availableSpeed();
    if (speed && !selectedSpeed && get(power)) throw new Error('Variable speed is unavailable');
    await writeChanged(power, true);
    if (speed && !selectedSpeed) {
      await read();
      selectedSpeed = availableSpeed();
      if (!selectedSpeed) throw new Error('Variable speed is unavailable');
    }
    if (selectedSpeed) await writeChanged(selectedSpeed, selectedSpeed.at(percent));
  });
  const setBrightness = value => command(async () => {
    const percent = range(value, 0, 100);
    if (!percent) return writeChanged(power, false);
    await writeChanged(brightness, brightness.at(percent));
  });
  const setTemperature = value => command(() => writeChanged(temperature, temperature.at(range(value, temperature.minMired, temperature.maxMired))));

  const readings = [];
  function bind(characteristic, getter, setter, props, targetService = service) {
    const target = targetService.getCharacteristic(characteristic);
    if (props) target.setProps(props);
    readings.push([targetService, characteristic, getter]);
    target.onGet(() => {
      // A HAP request can include every characteristic on the device. Serve
      // the last confirmed state while one background read refreshes it.
      if (!closed && !refreshInFlight && Date.now() - lastRead > STATE_MAX_AGE_MS) {
        void refresh().catch(() => {});
      }
      try { return getter(); }
      catch { throw new api.hap.HapStatusError(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE); }
    });
    if (setter) target.onSet(setter);
  }
  const readPercent = property => {
    if (!property) throw new Error('MIoT speed or brightness unavailable');
    const percent = property.percent(get(property));
    if (percent === undefined) throw new Error('Unknown MIoT speed or brightness');
    return percent;
  };
  const fanPercent = () => !get(power) ? 0 : speed ? readPercent(availableSpeed()) : 100;

  function additionalService(type, name, subtype) {
    return hapAccessory.getServiceById(type, subtype) || hapAccessory.addService(type, name, subtype);
  }
  function switchService(name, subtype, property, on = true, off = false) {
    if (!property) return;
    const target = additionalService(S.Switch, name, subtype);
    bind(C.On, () => get(property) === on, value => command(() => writeChanged(property, value ? on : off)), undefined, target);
  }

  if (kind === 'fan') {
    bind(C.Active, () => get(power) ? C.Active.ACTIVE : C.Active.INACTIVE,
      value => setPower(value === C.Active.ACTIVE));
    bind(C.CurrentFanState, () => get(power) ? C.CurrentFanState.BLOWING_AIR : C.CurrentFanState.INACTIVE);
    bind(C.TargetFanState, () => { get(power); return C.TargetFanState.MANUAL; },
      async value => { if (value !== C.TargetFanState.MANUAL) throw new Error('Automatic fan mode is unavailable'); },
      { validValues: [C.TargetFanState.MANUAL] });
    if (speed) bind(C.RotationSpeed, fanPercent, setSpeed);
    if (swing) bind(C.SwingMode, () => get(swing) ? C.SwingMode.SWING_ENABLED : C.SwingMode.SWING_DISABLED,
      value => command(() => writeChanged(swing, value === C.SwingMode.SWING_ENABLED)));
    if (childLock) bind(C.LockPhysicalControls, () => get(childLock) ? C.LockPhysicalControls.CONTROL_LOCK_ENABLED : C.LockPhysicalControls.CONTROL_LOCK_DISABLED,
      value => command(() => writeChanged(childLock, value === C.LockPhysicalControls.CONTROL_LOCK_ENABLED)));
    if (mode) switchService('Natural wind', 'mijia-natural-wind', mode, mode.natural, mode.normal);
    switchService('Ionizer', 'mijia-ionizer', anion);
    switchService('Buzzer', 'mijia-buzzer', buzzer);
    if (indicatorBrightness) {
      const target = additionalService(S.Lightbulb, 'Indicator', 'mijia-indicator');
      bind(C.On, () => readPercent(indicatorBrightness) > 0,
        value => command(() => writeChanged(indicatorBrightness, indicatorBrightness.at(value ? 100 : 0))), undefined, target);
      bind(C.Brightness, () => readPercent(indicatorBrightness),
        value => command(() => writeChanged(indicatorBrightness, indicatorBrightness.at(range(value, 0, 100)))), undefined, target);
    } else switchService('Indicator', 'mijia-indicator-switch', indicatorOn);
    if (ambientTemperature) {
      const target = additionalService(S.TemperatureSensor, 'Ambient temperature', 'mijia-ambient-temperature');
      bind(C.CurrentTemperature, () => get(ambientTemperature), undefined, undefined, target);
    }
    if (humidity) {
      const target = additionalService(S.HumiditySensor, 'Relative humidity', 'mijia-humidity');
      bind(C.CurrentRelativeHumidity, () => get(humidity), undefined, undefined, target);
    }
  } else {
    bind(C.On, () => get(power), setPower);
    if (brightness) bind(C.Brightness, () => readPercent(brightness), setBrightness);
    if (temperature) bind(C.ColorTemperature, () => temperature.mired(get(temperature)), setTemperature,
      { minValue: temperature.minMired, maxValue: temperature.maxMired });
  }

  const fanModeSequence = !speed ? 5 : speed.levels === 2 ? 1 : 0;
  function fanState() {
    if (!reachable) return {};
    try {
      const percent = fanPercent();
      return {
        fanMode: percent === 0 ? 0 : !speed || percent > 83 ? 3 : speed.levels > 2 && percent >= 50 ? 2 : 1,
        fanModeSequence,
        percentCurrent: percent, percentSetting: percent,
      };
    } catch { return {}; }
  }

  function matterState() {
    // A device which answers OnOff but temporarily withholds its required fan
    // speed or light level cannot truthfully report a complete Matter state.
    const matterReachable = reachable && (kind === 'fan'
      ? !states.get(power) || !speed || Boolean(availableSpeed())
      : (!brightness || states.has(brightness)) && (!temperature || !brightness || states.has(temperature)));
    const clusters = { bridgedDeviceBasicInformation: { reachable: matterReachable } };
    if (kind === 'fan') {
      clusters.fanControl = { fanModeSequence, ...fanState() };
    } else {
      clusters.onOff = reachable ? { onOff: states.get(power) } : {};
      if (brightness) clusters.levelControl = {
        minLevel: 1, maxLevel: 254,
        ...(states.has(brightness) ? { currentLevel: Math.max(1, Math.round(brightness.percent(states.get(brightness)) * 254 / 100)) } : {}),
      };
      if (brightness && temperature) clusters.colorControl = {
        colorMode: 2, colorTempPhysicalMinMireds: temperature.minMired, colorTempPhysicalMaxMireds: temperature.maxMired,
        coupleColorTempToLevelMinMireds: temperature.minMired,
        ...(states.has(temperature) ? { colorTemperatureMireds: temperature.mired(states.get(temperature)) } : {}),
      };
    }
    return clusters;
  }

  function reportMatter() {
    if (!matterReady || closed) return Promise.resolve();
    reportTail = reportTail.then(async () => {
      if (closed) return;
      const state = matterState();
      const projection = JSON.stringify(state);
      if (projection === lastMatterReport) return;
      // Homebridge's fan attribute callbacks also observe local state changes.
      // A matching observed value is an echo and must never send cloud writes.
      for (const [cluster, value] of Object.entries(state)) {
        if (!Object.keys(value).length) continue;
        reportingFan = cluster === 'fanControl';
        try { await api.matter.updateAccessoryState(uuid, cluster, value); }
        finally { reportingFan = false; }
      }
      lastMatterReport = projection;
    }).catch(() => log?.warn?.('Mijia Matter state report failed.'));
    return reportTail;
  }

  async function refresh() {
    if (closed) return;
    if (!refreshInFlight) {
      refreshInFlight = enqueue(read).finally(() => { refreshInFlight = undefined; });
    }
    await refreshInFlight;
    await reportMatter();
    return reachable;
  }

  async function registerMatter() {
    if (!api.matter || closed || matterReady) return;
    if (inRegistration) return inRegistration;
    inRegistration = installMatter().finally(() => { inRegistration = undefined; });
    return inRegistration;
  }

  async function readMetadataSnapshot() {
    assertOpen();
    const selected = device;
    const route = routeKey(selected);
    lastMetadataAttempt = Date.now();
    const row = await provider.readMetadata(selected);
    if (closed || route !== routeKey(device)) throw new Error('Mijia home or account changed');
    lastMetadata = { route, row };
    return metadataSnapshot(selected, row);
  }

  async function buildMatterEndpoint() {
    const matter = api.matter;
    const typeName = kind === 'fan' ? 'Fan' : !brightness ? 'OnOffLight' : temperature ? 'ColorTemperatureLight' : 'DimmableLight';
    const types = matter.deviceTypes;
    if (!types[typeName]) return;
    const handlers = {};
    if (kind === 'fan') {
      handlers.fanControl = {
        fanModeChange: async ({ fanMode }) => {
          if (reportingFan || fanState().fanMode === fanMode) return;
          if (![0, 1, 2, 3, 4].includes(fanMode) || (!speed && [1, 2].includes(fanMode)) || (speed?.levels === 2 && fanMode === 2)) throw new Error('Unsupported fan mode');
          if (fanMode === 4) return setPower(true);
          await setSpeed([0, 33, 67, 100][fanMode]);
        },
        percentSettingChange: async ({ percentSetting }) => {
          if (reportingFan || percentSetting == null || fanState().percentSetting === percentSetting) return;
          await setSpeed(percentSetting);
        },
      };
    } else {
      handlers.onOff = { on: () => setPower(true), off: () => setPower(false), toggle: () => command(() => writeChanged(power, !get(power))) };
      if (brightness) {
        const setLevel = (request, withOnOff) => command(async () => {
          const level = range(request.level, 0, 254);
          if (withOnOff && level === 0) return writeChanged(power, false);
          await writeChanged(brightness, brightness.at(Math.max(1, level * 100 / 254)));
          if (withOnOff) await writeChanged(power, true);
        });
        handlers.levelControl = { moveToLevel: request => setLevel(request, false), moveToLevelWithOnOff: request => setLevel(request, true) };
        if (temperature) handlers.colorControl = {
          stopAllColorMovement: async () => {},
          moveToColorTemperatureLogic: ({ colorTemperatureMireds }) => setTemperature(colorTemperatureMireds),
        };
      }
    }
    endpoint = {
      UUID: uuid, deviceType: types[typeName], displayName: label(device.name, 32),
      serialNumber: label(String(device.deviceId ?? device.id), 32), manufacturer: 'Xiaomi',
      model: label(device.model, 32), context: { mijiaIdentity: identity },
      clusters: matterState(), handlers,
    };
    let initial = metadataSnapshot(device);
    try { initial = await readMetadataSnapshot(); } catch { /* Keep the discovered room/name if the cloud is offline. */ }
    assertOpen();
    const source = {
      initial, canRead: true,
      read: readMetadataSnapshot,
      write: async patch => {
        assertOpen();
        const selected = device;
        const baseline = lastMetadata;
        const scope = scopeOfDevice(selected);
        if (!baseline || baseline.route !== routeKey(selected) || !baseline.row.version) throw new Error('Mijia metadata baseline changed');
        const row = baseline.row;
        // The provider checks this exact readback version before mutating any
        // field, so intervening Mi Home edits cannot be overwritten.
        const update = { version: row.version };
        if (patch.name !== undefined) update.name = patch.name;
        if (patch.roomKey !== undefined) {
          const target = row.rooms?.find(room => keyForRoom(scope, room.id) === patch.roomKey);
          if (!target) throw new Error('Unknown Mijia room');
          update.roomId = String(target.id);
        }
        await provider.writeMetadata(selected, update);
      },
    };
    const { attachBridgedMetadata } = await import('./matterdesk/bridged-cluster.mjs');
    metadata = await attachBridgedMetadata(endpoint, {
      directory: storagePath, namespace: NAMESPACE, identity, name: label(device.name, 160), source,
      label: value => label(value, 32),
      update: async (cluster, attrs) => {
        await matter.updateAccessoryState(uuid, cluster, attrs);
        if (attrs.state?.identity === identity && attrs.state.name) {
          hapAccessory.displayName = label(attrs.state.name, 64);
          info?.setCharacteristic(C.Name, hapAccessory.displayName);
        }
      },
      warn: () => log?.warn?.('Mijia metadata state update failed.'),
    });
  }

  async function installMatter() {
    const matter = api.matter;
    try {
      if (!metadata) await buildMatterEndpoint();
      if (!endpoint || !metadata) return;
      if (!endpointRegistered) {
        await matter.registerPlatformAccessories(pluginName, platformName, [endpoint]);
        endpointRegistered = true;
      }
      const deadline = Date.now() + 15000;
      // Restored native endpoints briefly expose their original cached structure.
      while ((await matter.getAccessoryState(uuid, 'matterDeskPluginMetadata'))?.state?.identity !== identity) {
        if (closed || Date.now() > deadline) throw new Error('Matter endpoint did not become ready');
        await new Promise(resolve => setTimeout(resolve, 75));
      }
      if (closed) return;
      await metadata.start();
      matterReady = true;
      await reportMatter();
    } catch (error) {
      if (!endpointRegistered) {
        metadata?.stop();
        metadata = undefined;
        endpoint = undefined;
      }
      throw error;
    }
  }

  function updateDevice(next) {
    return enqueue(async () => {
      const changedRoute = routeKey(device) !== routeKey(next);
      const changedMetadata = device.name !== next.name || device.roomId !== next.roomId || device.roomName !== next.roomName;
      device = next;
      if (changedRoute) {
        reachable = false;
        states.clear();
        lastRead = 0;
        lastMetadata = undefined;
      }
      if (metadata) {
        if (changedRoute || changedMetadata || (!lastMetadata && Date.now() - lastMetadataAttempt > 60000)) {
          // Discovery may still hold the old name after an accepted metadata
          // edit. Confirm any changed source baseline before observing it.
          try { metadata.observe(await readMetadataSnapshot()); }
          catch {
            if (!lastMetadata) metadata.observe(metadataSnapshot(device));
          }
        }
      } else {
        hapAccessory.displayName = label(device.name, 64);
        info?.setCharacteristic(C.Name, hapAccessory.displayName);
      }
    });
  }

  async function close() {
    closed = true;
    metadata?.stop();
    await Promise.allSettled([tail, reportTail, inRegistration]);
    metadata?.stop();
  }

  async function remove() {
    await close();
    if (endpoint && api.matter) await api.matter.unregisterPlatformAccessories(pluginName, platformName, [endpoint]);
    retireMetadata(storagePath, NAMESPACE, identity);
  }

  return { kind, hapAccessory, refresh, registerMatter, updateDevice, close, remove };
}
