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

export const pluginMetadataDefinition = {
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
}
