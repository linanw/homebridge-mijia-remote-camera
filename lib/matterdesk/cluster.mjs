import { ClusterBehavior } from '@matter/main'
import { ClusterModel } from '@matter/main/model'
import { ClusterType, Status, StatusResponseError } from '@matter/main/types'
import { AccessoryMetadata } from './metadata.mjs'

export const PLUGIN_METADATA_ID = 0xFFF1FC03
function field(name, id, type, extra = {}) {
  return {
    tag: 'field',
    name,
    id,
    type,
    conformance: 'M',
    ...extra,
  }
}
function text(name, id, limit, extra = {}) {
  return field(name, id, 'string', { constraint: `max ${limit}`, ...extra })
}
function attr(name, id, type, extra = {}) {
  return {
    tag: 'attribute',
    name,
    id,
    type,
    access: 'R V',
    conformance: 'M',
    ...extra,
  }
}

export const PluginMetadata = new ClusterModel({
  name: 'MatterDeskPluginMetadata',
  id: PLUGIN_METADATA_ID,
  classification: 'application',
  children: [
    {
      tag: 'attribute',
      name: 'ClusterRevision',
      id: 0xFFFD,
      type: 'ClusterRevision',
      default: 1,
    },
    attr('State', 0, 'StateStruct'),
    attr('Rooms', 1, 'list', {
      constraint: 'max 256',
      children: [
        field('entry', 0, 'RoomStruct'),
      ],
    }),
    {
      tag: 'datatype',
      name: 'StateStruct',
      type: 'struct',
      children: [
        text('Identity', 0, 96),
        text('Version', 1, 64),
        text('Name', 2, 160),
        text('RoomKey', 3, 96),
        field('WriteMask', 4, 'uint8'),
        text('LastRequest', 5, 36),
        field('AppleStatus', 6, 'uint8'),
        field('SourceStatus', 7, 'uint8'),
      ],
    },
    {
      tag: 'datatype',
      name: 'RoomStruct',
      type: 'struct',
      children: [
        text('Key', 0, 96),
        text('Label', 1, 160),
      ],
    },
    {
      tag: 'command',
      name: 'SetMetadata',
      id: 0,
      access: 'M',
      conformance: 'M',
      direction: 'request',
      response: 'status',
      children: [
        text('Identity', 0, 96),
        text('ExpectedVersion', 1, 64),
        text('RequestKey', 2, 36),
        text('Name', 3, 160, { conformance: 'O' }),
        text('RoomKey', 4, 96, { conformance: 'O' }),
      ],
    },
  ],
})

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
