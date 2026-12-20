const urnName = (type, category) => {
  if (typeof type !== 'string') return undefined;
  const fields = type.split(':');
  return fields[0] === 'urn' && fields[1] === 'miot-spec-v2' && fields[2] === category ? fields[3] : undefined;
};

const numericFormats = new Set(['uint8', 'uint16', 'uint32', 'int8', 'int16', 'int32', 'float', 'double']);

function properties(service, names, format, { write = true } = {}) {
  if (!Array.isArray(service.properties)) return [];
  return service.properties.filter(row => names.includes(urnName(row?.type, 'property'))
    && Array.isArray(row.access) && row.access.includes('read') && (!write || row.access.includes('write'))
    && Number.isInteger(row.iid) && row.iid > 0 && format(row.format))
    .map(row => ({ ...row, siid: service.iid, piid: row.iid }));
}

function property(service, names, format, options) {
  return service ? properties(service, names, format, options)[0] : undefined;
}

function standardService(spec, name) {
  return spec.services.find(service => urnName(service?.type, 'service') === name && Number.isInteger(service.iid));
}

function userDefinedZa5Speed(spec) {
  if (spec.type.split(':')[5] !== 'zhimi-za5') return;
  const service = spec.services.find(row => row.iid === 6
      && row.type?.startsWith('urn:zhimi-spec:service:custom-service:00007801:zhimi-za5:'));
  const item = service?.properties?.find(row => row.iid === 8 && row.format === 'uint8'
      && row.type?.startsWith('urn:zhimi-spec:property:speed-level:00000008:zhimi-za5:')
      && row.access?.includes('read') && row.access?.includes('write'));
  return item ? scale({ ...item, siid: service.iid, piid: item.iid }) : undefined;
}

function naturalMode(property) {
  if (!property || !Array.isArray(property['value-list'])) return;
  const labels = property['value-list'];
  const natural = labels.find(row => ['natural', 'natural wind'].includes(row.description?.toLowerCase()));
  const normal = labels.find(row => ['normal', 'normal wind', 'straight wind', 'direct wind'].includes(row.description?.toLowerCase()));
  if (Number.isFinite(natural?.value) && Number.isFinite(normal?.value) && natural.value !== normal.value) {
    return { ...property, natural: natural.value, normal: normal.value, accepts: value => labels.some(row => row.value === value) };
  }
}

function sensor(property, unit) {
  if (!property || property.unit !== unit) return;
  const range = property['value-range'];
  if (!Array.isArray(range) || range.length !== 3 || !range.every(Number.isFinite) || range[0] > range[1]) return;
  return { ...property, accepts: value => Number.isFinite(value) && value >= range[0] && value <= range[1] };
}

function scale(property) {
  if (!property) return;
  const list = property['value-list'];
  if (Array.isArray(list) && list.length > 1) {
    const values = [...new Set(list.map(item => item.value))].filter(Number.isFinite).sort((a, b) => a - b);
    if (values.length !== list.length || values.length < 2) return;
    // The MIoT fan-level value list expresses ordered discrete speeds.
    return {
      ...property, levels: values.length,
      at: percent => values[Math.max(0, Math.min(values.length - 1, Math.round(percent * values.length / 100) - 1))],
      percent: value => {
        const index = values.indexOf(value);
        return index < 0 ? undefined : Math.round((index + 1) * 100 / values.length);
      },
      accepts: value => values.includes(value),
    };
  }
  const range = property['value-range'];
  if (!Array.isArray(range) || range.length !== 3 || !range.every(Number.isFinite)) return;
  const [min, max, step] = range;
  if (min < 0 || max <= min || step <= 0 || step > max - min || max > 0xffffffff) return;
  const maximum = min + Math.floor((max - min) / step) * step;
  // All standard MIoT brightness/fan speed ranges are nonnegative. A native
  // percentage range [1,100,1] retains its percentage; other ranges are scaled.
  const quantize = value => Math.min(maximum, Math.max(min, min + Math.round((value - min) / step) * step));
  return {
    ...property, min, max: maximum, levels: Math.floor((maximum - min) / step) + 1,
    at: percent => quantize(percent * maximum / 100),
    percent: value => Number.isFinite(value) && value >= min && value <= maximum ? Math.round(value * 100 / maximum) : undefined,
    accepts: value => Number.isFinite(value) && value >= min && value <= maximum,
    quantize,
  };
}

/** Map only standardized, read-write MIoT properties. Unsupported capabilities are absent. */
export function getMiotCapabilities(spec) {
  const kind = urnName(spec?.type, 'device');
  if (!['fan', 'light'].includes(kind) || !Array.isArray(spec.services)) return undefined;
  const service = spec.services.find(row => urnName(row?.type, 'service') === kind && Number.isInteger(row.iid) && row.iid > 0
    && property(row, ['on'], format => format === 'bool'));
  if (!service) return undefined;
  const power = property(service, ['on'], format => format === 'bool');
  const number = format => numericFormats.has(format);
  if (kind === 'fan') {
    // Some Xiaomi models publish two standard fan-level properties: the
    // button presets and a finer speed adjustment. Choose the actual finest
    // advertised read/write range, independent of its property IID.
    const standardSpeed = properties(service, ['speed-level', 'fan-level'], number)
      .map(scale).filter(Boolean).sort((a, b) => b.levels - a.levels)[0];
    const vendorSpeed = userDefinedZa5Speed(spec);
    const speed = vendorSpeed || standardSpeed;
    const fallbackSpeed = vendorSpeed && standardSpeed ? standardSpeed : undefined;
    const bool = format => format === 'bool';
    const swing = property(service, ['horizontal-swing'], bool);
    const mode = naturalMode(property(service, ['mode'], number));
    const childLock = property(standardService(spec, 'physical-controls-locked'), ['physical-controls-locked'], bool);
    const anion = property(service, ['anion'], bool);
    const indicator = standardService(spec, 'indicator-light');
    const dimmer = scale(property(indicator, ['brightness'], number));
    const indicatorBrightness = dimmer?.at(0) === 0 ? dimmer : undefined;
    const indicatorOn = indicatorBrightness ? undefined : property(indicator, ['on'], bool);
    const buzzer = property(standardService(spec, 'alarm'), ['alarm'], bool);
    const environment = standardService(spec, 'environment');
    const ambientTemperature = sensor(property(environment, ['temperature'], number, { write: false }), 'celsius');
    const humidity = sensor(property(environment, ['relative-humidity'], number, { write: false }), 'percentage');
    return { kind, power, speed, fallbackSpeed, swing, mode, childLock, anion, indicatorBrightness, indicatorOn, buzzer, ambientTemperature, humidity };
  }
  const brightness = properties(service, ['brightness'], number).map(scale).find(Boolean);
  const kelvin = properties(service, ['color-temperature'], number).map(scale)
    .find(item => item?.quantize && item.min > 0 && item.unit === 'kelvin');
  let temperature;
  if (kelvin?.quantize && kelvin.min > 0 && kelvin.unit === 'kelvin') {
    const minMired = Math.ceil(1e6 / kelvin.max);
    const maxMired = Math.floor(1e6 / kelvin.min);
    if (minMired >= 1 && maxMired <= 65279 && minMired < maxMired) {
      temperature = {
        ...kelvin, minMired, maxMired,
        at: mired => kelvin.quantize(1e6 / mired),
        mired: value => kelvin.accepts(value) ? Math.min(maxMired, Math.max(minMired, Math.round(1e6 / value))) : undefined,
      };
    }
  }
  return { kind, power, brightness, temperature };
}
