import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { AccessoryMetadata } from './metadata.mjs';
import { pluginMetadataDefinition } from './cluster-schema.mjs';

// Bridge types and behaviors must share the host Homebridge's matter.js
// instance. The camera's standalone matter implementation has its own copy.
function hostRequire() {
  if (process.argv[1]) {
    try { return createRequire(createRequire(realpathSync(process.argv[1])).resolve('homebridge')); }
    catch (error) {
      if (!['MODULE_NOT_FOUND', 'ENOENT'].includes(error.code)) throw error;
    }
  }
  return createRequire(createRequire(import.meta.url).resolve('homebridge'));
}
const fromBridge = hostRequire();
export const hostImport = name => import(pathToFileURL(fromBridge.resolve(name).replace('/dist/cjs/', '/dist/esm/')).href);
const { ClusterModel } = await hostImport('@matter/main/model');
const { ClusterType, Status, StatusResponseError } = await hostImport('@matter/main/types');
const { ClusterBehavior } = await hostImport('@matter/main');
const { BridgedDeviceBasicInformationServer } = await hostImport('@matter/main/behaviors/bridged-device-basic-information');
const Base = ClusterBehavior.for(ClusterType(new ClusterModel(structuredClone(pluginMetadataDefinition))));

export async function attachBridgedMetadata(accessory, options) {
  const record = new AccessoryMetadata(options);
  const stableId = createHash('sha256').update(options.namespace + '/' + options.identity).digest('hex').slice(0, 32);
  class StableBridgedInformation extends BridgedDeviceBasicInformationServer {
    async initialize() {
      this.state.uniqueId = stableId;
      await super.initialize();
    }
  }
  let stopped = false;
  let timer;
  let running;
  let last;
  function schedule(delay) {
    clearTimeout(timer);
    if (!stopped) {
      timer = setTimeout(tick, delay);
      timer.unref();
    }
  }
  function tick() {
    if (stopped || running) return running;
    running = Promise.resolve().then(async () => {
      await record.reconcile();
      if (stopped) return;
      const projection = record.projection();
      const serialized = JSON.stringify(projection);
      if (last === serialized) return;
      await options.update(Base.id, projection);
      await options.update('bridgedDeviceBasicInformation', { nodeLabel: options.label(projection.state.name) });
      last = serialized;
    }).catch(() => options.warn?.()).finally(() => {
      running = undefined;
      schedule(record.data.work ? 1000 : 15000);
    });
    return running;
  }

  class MetadataServer extends Base {
    async setMetadata(request) {
      const fabric = this.context.session?.associatedFabric;
      if (fabric?.globalId == null) throw new StatusResponseError('Authenticated fabric required', Status.UnsupportedAccess);
      try {
        await record.accept(String(fabric.globalId), request);
        const projection = record.projection();
        this.state.state = projection.state;
        this.state.rooms = projection.rooms;
        schedule(0);
      } catch (error) {
        throw new StatusResponseError(error.message, Status.InvalidAction);
      }
    }
  }
  accessory.deviceType = accessory.deviceType.with(StableBridgedInformation, MetadataServer);
  const initial = record.projection();
  accessory.clusters ??= {};
  accessory.clusters[Base.id] = initial;
  accessory.displayName = options.label(initial.state.name);
  return {
    start: tick,
    observe(snapshot) {
      if (stopped || record.data.work) return;
      const before = record.data.state.version;
      record.observe(snapshot);
      record.refreshBinding();
      if (before === record.data.state.version) return;
      record.commit();
      record.inventory();
      schedule(0);
    },
    stop() {
      stopped = true;
      record.closed = true;
      clearTimeout(timer);
    },
  };
}
