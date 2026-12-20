import { ClusterBehavior } from '@matter/main'
import { ClusterModel } from '@matter/main/model'
import { ClusterType, Status, StatusResponseError } from '@matter/main/types'
import { AccessoryMetadata } from './metadata.mjs'

import { pluginMetadataDefinition } from './cluster-schema.mjs'
export { PLUGIN_METADATA_ID } from './cluster-schema.mjs'

export const PluginMetadata = new ClusterModel(structuredClone(pluginMetadataDefinition))

const Base = ClusterBehavior.for(ClusterType(PluginMetadata))
export function attachMetadata(accessory, options) {
  const record = new AccessoryMetadata(options)
  const cluster = Base.id
  let stopped = false
  let timer
  let running
  let last
  function schedule(delay) {
    clearTimeout(timer)
    if (!stopped) {
      timer = setTimeout(tick, delay)
      timer.unref()
    }
  }
  function tick() {
    if (stopped || running) {
      return running
    }
    running = Promise.resolve()
      .then(async () => {
        await record.reconcile()
        if (stopped) {
          return
        }
        const projection = record.projection()
        const serialized = JSON.stringify(projection)
        if (serialized !== last) {
          await options.update(cluster, projection)
          if (options.shouldUpdateLabel(projection)) {
            await options.update('basicInformation', { nodeLabel: options.label(projection.state.name) })
          }
          last = serialized
        }
      })
      .catch(error => options.warn?.(error))
      .finally(() => {
        running = undefined
        schedule(record.data.work ? 1000 : 15000)
      })
    return running
  }

  class MetadataServer extends Base {
    async setMetadata(request) {
      const fabric = this.context.session?.associatedFabric
      if (fabric?.globalId == null) {
        throw new StatusResponseError(
          'Authenticated fabric required',
          Status.UnsupportedAccess,
        )
      }
      try {
        await record.accept(String(fabric.globalId), request)
        const projection = record.projection()
        this.state.state = projection.state
        this.state.rooms = projection.rooms
        schedule(0)
      } catch (error) {
        throw new StatusResponseError(error.message, Status.InvalidAction)
      }
    }
  }
  accessory.deviceType = accessory.deviceType.with(MetadataServer)
  const initial = record.projection()
  accessory.clusters ??= {}
  accessory.clusters[cluster] = initial
  accessory.displayName = options.label(initial.state.name)
  return {
    start: tick,
    observe(snapshot) {
      if (stopped || record.data.work) return
      const before = record.data.state.version
      record.observe(snapshot)
      record.refreshBinding()
      if (before === record.data.state.version) return
      record.commit()
      record.inventory()
      schedule(0)
    },
    stop: () => {
      stopped = true
      record.closed = true
      clearTimeout(timer)
    },
  }
}
