/**
 * Flow replay contracts.
 *
 * A flow network is an independent overlay keyed by `assemblyId`, not a field
 * in `Assembly_Definition.json` (that schema is closed, and the definition is
 * the geometry/assembly truth). Medium, topology and工况 belong to process
 * engineering; TwinKit only replays a simulation's result as a read-only
 * visual proxy — never a control path, never a CFD solver.
 *
 * This module is DOM-free: it validates untrusted JSON and a fixed-stride
 * binary exchange format before either reaches a renderer. No rule may be
 * implemented twice — the closed key sets here are checked against
 * `schemas/flow-network.schema.json` by the parity test.
 */
import { formatValidationIssues, type ValidationIssue, type ValidationReport } from './validate.js';

/** World-space point, metres, right-handed Y-up. Same convention as the definition. */
export type FlowVec3 = readonly [number, number, number];

/** A directed centreline derived from a run of pipe nodes. */
export interface FlowPath {
  id: string;
  nodeIds: readonly string[];
  axis: readonly FlowVec3[];
  /** Inner radius in metres; > 0. Geometry containment and v=Q/A both depend on it. */
  innerRadius: number;
  medium?: string;
}

/** A point device whose reading is a scalar channel sampled at its node. */
export interface FlowDevice {
  id: string;
  nodeId: string;
  kind: 'meter' | 'regulator';
  /** Must name a scalar channel (kind !== 'velocity'). */
  channel: string;
  unit?: string;
}

/** One float column in the binary exchange stream. Vectors are three columns. */
export interface FlowChannel {
  name: string;
  kind: 'pressure' | 'flowRate' | 'temperature' | 'velocity';
  unit: string;
  /** Required for velocity: group id and component; x/y/z must be contiguous and ordered. */
  vector?: { group: string; component: 'x' | 'y' | 'z' };
}

export interface FlowNetwork {
  schema: 'twinkit.flow-network.v1';
  assemblyId: string;
  definitionVersion: string;
  /** Prefix sums over path axis lengths; length === paths.length + 1. */
  sampleOffsets: readonly number[];
  /** Every binary column, in column order; a velocity group occupies three. */
  channels: readonly FlowChannel[];
  paths: readonly FlowPath[];
  devices: readonly FlowDevice[];
}

/** First four bytes of a `flow-series.bin`: ASCII 'TKF1'. */
export const FLOW_SERIES_MAGIC = 'TKF1';

/** 4-byte magic + three u32 fields. */
export const FLOW_SERIES_HEADER_BYTES = 16;

/** Decoded 16-byte header. Counts are u32; tSeconds is f32 per frame. */
export interface FlowSeriesHeader {
  magic: string;
  frameCount: number;
  sampleCount: number;
  channelCount: number;
}

/** A validated binary series, with typed views over the caller's ArrayBuffer. */
export interface FlowSeries {
  header: FlowSeriesHeader;
  /** Monotonic frame times, one f32 per frame. */
  times: Float32Array;
  /** Column values, frameCount × sampleCount × channelCount f32. */
  values: Float32Array;
}

export interface FlowValidationOptions {
  /** Node ids from the definition this overlay was exported against. */
  definitionNodeIds?: ReadonlySet<string>;
  /** Exact definition version required by the overlay. */
  definitionVersion?: string;
}

const MAX_ISSUES = 40;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const isVec3 = (value: unknown): boolean =>
  Array.isArray(value) && value.length === 3 && value.every(isNumber);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

class IssueCollector {
  private readonly issues: ValidationIssue[] = [];
  private truncated = false;

  add(path: string, code: string, message: string): void {
    if (this.issues.length >= MAX_ISSUES) {
      this.truncated = true;
      return;
    }
    this.issues.push({ path, code, message });
  }

  report(): ValidationReport {
    if (this.truncated) {
      this.issues.push({
        path: '',
        code: 'truncated',
        message: `More than ${MAX_ISSUES} issues; the rest was not reported.`,
      });
    }
    return { ok: this.issues.length === 0, issues: this.issues };
  }
}

/** Closed key sets, in lockstep with `schemas/flow-network.schema.json`. */
export const FLOW_ROOT_KEYS = ['schema', 'assemblyId', 'definitionVersion', 'sampleOffsets', 'channels', 'paths', 'devices'] as const;
export const FLOW_PATH_KEYS = ['id', 'nodeIds', 'axis', 'innerRadius', 'medium'] as const;
export const FLOW_DEVICE_KEYS = ['id', 'nodeId', 'kind', 'channel', 'unit'] as const;
export const FLOW_CHANNEL_KEYS = ['name', 'kind', 'unit', 'vector'] as const;
export const FLOW_VECTOR_KEYS = ['group', 'component'] as const;

function rejectUnknownKeys(value: Record<string, unknown>, keys: readonly string[], path: string, out: IssueCollector): void {
  for (const key of Object.keys(value)) {
    if (keys.includes(key)) continue;
    const at = path ? `${path}.${key}` : key;
    out.add(at, 'unknown-field', `${key} is not allowed here.`);
  }
}

const CHANNEL_KINDS = ['pressure', 'flowRate', 'temperature', 'velocity'] as const;
const VECTOR_COMPONENTS = ['x', 'y', 'z'] as const;

/**
 * Validate a flow overlay. Without `options`, structural rules only;
 * with them, also check version binding and that every referenced node exists.
 */
export function validateFlowNetwork(value: unknown, options: FlowValidationOptions = {}): ValidationReport {
  const out = new IssueCollector();
  if (!isObject(value)) {
    out.add('', 'expected-object', 'Flow network must be an object.');
    return out.report();
  }
  rejectUnknownKeys(value, FLOW_ROOT_KEYS, '', out);

  if (value['schema'] !== 'twinkit.flow-network.v1') {
    out.add('schema', 'invalid-schema', 'schema must be "twinkit.flow-network.v1".');
  }
  for (const field of ['assemblyId', 'definitionVersion'] as const) {
    if (!isNonEmptyString(value[field])) out.add(field, 'invalid-string', `${field} must be a non-empty string.`);
  }
  if (options.definitionVersion !== undefined && value['definitionVersion'] !== options.definitionVersion) {
    out.add('definitionVersion', 'version-mismatch',
      `Overlay was exported for ${String(value['definitionVersion'])}; current document is ${options.definitionVersion}. Re-export the overlay.`);
  }

  if (!Array.isArray(value['channels']) || value['channels'].length === 0) {
    out.add('channels', 'empty-channels', 'channels must be a non-empty array.');
  }
  const channelNames = new Set<string>();
  const velocityGroups = new Map<string, number[]>();
  if (Array.isArray(value['channels'])) {
    value['channels'].forEach((raw, index) => {
      const path = `channels[${index}]`;
      if (!isObject(raw)) { out.add(path, 'expected-object', 'Channel must be an object.'); return; }
      rejectUnknownKeys(raw, FLOW_CHANNEL_KEYS, path, out);
      if (!isNonEmptyString(raw['name'])) out.add(`${path}.name`, 'invalid-string', 'Channel name must be non-empty.');
      else if (channelNames.has(raw['name'])) out.add(`${path}.name`, 'duplicate-channel', `Duplicate channel name: ${raw['name']}.`);
      else channelNames.add(raw['name']);
      if (!CHANNEL_KINDS.includes(raw['kind'] as typeof CHANNEL_KINDS[number])) {
        out.add(`${path}.kind`, 'invalid-kind', 'kind must be pressure, flowRate, temperature or velocity.');
      }
      if (!isNonEmptyString(raw['unit'])) out.add(`${path}.unit`, 'invalid-string', 'Channel unit must be non-empty.');

      const vector = raw['vector'];
      if (raw['kind'] === 'velocity') {
        if (!isObject(vector)) {
          out.add(`${path}.vector`, 'expected-object', 'A velocity channel needs vector { group, component }.');
        } else {
          rejectUnknownKeys(vector, FLOW_VECTOR_KEYS, `${path}.vector`, out);
          if (!isNonEmptyString(vector['group'])) out.add(`${path}.vector.group`, 'invalid-string', 'vector.group must be non-empty.');
          if (!VECTOR_COMPONENTS.includes(vector['component'] as typeof VECTOR_COMPONENTS[number])) {
            out.add(`${path}.vector.component`, 'invalid-component', 'vector.component must be x, y or z.');
          }
          const group = isNonEmptyString(vector['group']) ? vector['group'] : '';
          const components = velocityGroups.get(group) ?? [];
          components.push(index);
          velocityGroups.set(group, components);
        }
      } else if (vector !== undefined) {
        out.add(`${path}.vector`, 'unexpected-field', 'Only velocity channels may carry vector.');
      }
    });
  }
  for (const [group, indexes] of velocityGroups) {
    if (indexes.length !== 3) {
      out.add('channels', 'invalid-velocity-group',
        `Velocity group "${group}" must have exactly three columns (x, y, z).`);
      continue;
    }
    const channels = value['channels'] as Record<string, unknown>[];
    const expected = ['x', 'y', 'z'];
    const actual = indexes.map((i) => (channels[i]!['vector'] as Record<string, unknown>)['component']);
    const contiguous = indexes[2] === indexes[1]! + 1 && indexes[1] === indexes[0]! + 1;
    if (!contiguous || actual.some((component, i) => component !== expected[i])) {
      out.add('channels', 'invalid-velocity-group',
        `Velocity group "${group}" columns must be contiguous and ordered x, y, z.`);
    }
  }
  if (velocityGroups.size > 1) {
    out.add('channels', 'multiple-velocity-groups',
      'Only one velocity group is supported per network in this schema version.');
  }

  if (!Array.isArray(value['paths'])) {
    out.add('paths', 'expected-array', 'paths must be an array.');
  } else {
    const pathIds = new Set<string>();
    value['paths'].forEach((raw, index) => {
      const path = `paths[${index}]`;
      if (!isObject(raw)) { out.add(path, 'expected-object', 'Path must be an object.'); return; }
      rejectUnknownKeys(raw, FLOW_PATH_KEYS, path, out);
      if (!isNonEmptyString(raw['id'])) out.add(`${path}.id`, 'invalid-string', 'Path id must be non-empty.');
      else if (pathIds.has(raw['id'])) out.add(`${path}.id`, 'duplicate-path', `Duplicate path id: ${raw['id']}.`);
      else pathIds.add(raw['id']);
      if (!Array.isArray(raw['nodeIds']) || raw['nodeIds'].length === 0
        || !raw['nodeIds'].every(isNonEmptyString)) {
        out.add(`${path}.nodeIds`, 'invalid-node-ids', 'nodeIds must be a non-empty array of strings.');
      } else if (options.definitionNodeIds) {
        raw['nodeIds'].forEach((nodeId, i) => {
          if (!options.definitionNodeIds!.has(nodeId as string)) {
            out.add(`${path}.nodeIds[${i}]`, 'unknown-node',
              `Node "${String(nodeId)}" is not in the referenced definition. Re-export the overlay.`);
          }
        });
      }
      if (!Array.isArray(raw['axis']) || raw['axis'].length < 2 || !raw['axis'].every(isVec3)) {
        out.add(`${path}.axis`, 'invalid-axis', 'axis needs at least two finite [x, y, z] points in metres.');
      }
      if (!isNumber(raw['innerRadius']) || (raw['innerRadius'] as number) <= 0) {
        out.add(`${path}.innerRadius`, 'invalid-radius', 'innerRadius must be a positive finite number of metres.');
      }
      if (raw['medium'] !== undefined && !isNonEmptyString(raw['medium'])) {
        out.add(`${path}.medium`, 'invalid-string', 'medium must be a non-empty string when present.');
      }
    });
  }

  if (!Array.isArray(value['devices'])) {
    out.add('devices', 'expected-array', 'devices must be an array.');
  } else {
    const deviceIds = new Set<string>();
    value['devices'].forEach((raw, index) => {
      const path = `devices[${index}]`;
      if (!isObject(raw)) { out.add(path, 'expected-object', 'Device must be an object.'); return; }
      rejectUnknownKeys(raw, FLOW_DEVICE_KEYS, path, out);
      if (!isNonEmptyString(raw['id'])) out.add(`${path}.id`, 'invalid-string', 'Device id must be non-empty.');
      else if (deviceIds.has(raw['id'])) out.add(`${path}.id`, 'duplicate-device', `Duplicate device id: ${raw['id']}.`);
      else deviceIds.add(raw['id']);
      if (!isNonEmptyString(raw['nodeId'])) out.add(`${path}.nodeId`, 'invalid-string', 'Device nodeId must be non-empty.');
      if (raw['kind'] !== 'meter' && raw['kind'] !== 'regulator') {
        out.add(`${path}.kind`, 'invalid-kind', 'Device kind must be meter or regulator.');
      }
      if (raw['unit'] !== undefined && !isNonEmptyString(raw['unit'])) {
        out.add(`${path}.unit`, 'invalid-string', 'unit must be a non-empty string when present.');
      }
      if (!isNonEmptyString(raw['channel'])) out.add(`${path}.channel`, 'invalid-string', 'Device channel must be non-empty.');
      else {
        const channel = Array.isArray(value['channels'])
          ? (value['channels'] as Record<string, unknown>[]).find((item) => isObject(item) && item['name'] === raw['channel'])
          : undefined;
        if (!channel) out.add(`${path}.channel`, 'unknown-channel', `Channel "${raw['channel']}" is not declared.`);
        else if (channel['kind'] === 'velocity') {
          out.add(`${path}.channel`, 'non-scalar-channel', 'A meter reading must bind to a scalar channel, not a velocity vector.');
        }
      }
    });
  }

  const offsets = value['sampleOffsets'];
  const sampleCount = Array.isArray(value['paths'])
    ? value['paths'].reduce((total, raw) => total + (isObject(raw) && Array.isArray(raw['axis']) ? raw['axis'].length : 0), 0)
    : 0;
  if (!Array.isArray(offsets) || offsets.length !== (Array.isArray(value['paths']) ? value['paths'].length + 1 : 1)
    || !offsets.every(isNumber)) {
    out.add('sampleOffsets', 'invalid-offsets', 'sampleOffsets must be paths.length + 1 finite numbers.');
  } else {
    let previous = -1;
    offsets.forEach((offset, i) => {
      if ((offset as number) < previous) out.add(`sampleOffsets[${i}]`, 'non-monotonic-offsets', 'Offsets must be monotonic.');
      previous = offset as number;
    });
    if (offsets[0] !== 0 || offsets[offsets.length - 1] !== sampleCount) {
      out.add('sampleOffsets', 'offset-mismatch',
        `sampleOffsets must span [0, ${sampleCount}] — the concatenated axis sample count.`);
    } else if (Array.isArray(value['paths'])) {
      value['paths'].forEach((raw, i) => {
        const expected = (offsets[i + 1] as number) - (offsets[i] as number);
        const actual = isObject(raw) && Array.isArray(raw['axis']) ? raw['axis'].length : 0;
        if (expected !== actual) {
          out.add(`sampleOffsets[${i + 1}]`, 'offset-mismatch',
            `Path ${i} has ${actual} axis samples but its offset span is ${expected}.`);
        }
      });
    }
  }

  return out.report();
}

export function isFlowNetwork(value: unknown, options?: FlowValidationOptions): value is FlowNetwork {
  return validateFlowNetwork(value, options).ok;
}

export function parseFlowNetwork(value: unknown, options?: FlowValidationOptions): FlowNetwork {
  const report = validateFlowNetwork(value, options);
  if (!report.ok) throw new TypeError(formatValidationIssues('Invalid flow network', report));
  return value as FlowNetwork;
}

/** The minimum a loader must know to bind an overlay to a live document. */
export interface FlowDocumentContext {
  version: string;
  nodeIds: ReadonlySet<string>;
}

/**
 * The production entry point. Structural validation alone cannot check
 * version binding or node resolution — the protocol package has no document.
 * This wrapper makes those checks mandatory: callers cannot forget to pass
 * the document they are loading against.
 */
export function parseFlowNetworkForDocument(value: unknown, document: FlowDocumentContext): FlowNetwork {
  return parseFlowNetwork(value, {
    definitionVersion: document.version,
    definitionNodeIds: document.nodeIds,
  });
}

/** Read the 16-byte header without touching frame data. */
export function readFlowSeriesHeader(bytes: ArrayBuffer): FlowSeriesHeader | undefined {
  if (bytes.byteLength < FLOW_SERIES_HEADER_BYTES) return undefined;
  const view = new DataView(bytes);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  return {
    magic,
    frameCount: view.getUint32(4, true),
    sampleCount: view.getUint32(8, true),
    channelCount: view.getUint32(12, true),
  };
}

/**
 * Validate the whole exchange stream against a network. Rejects bad magic,
 * a channel-count mismatch, non-monotonic times and any non-finite value.
 * No renderer is involved; returned arrays are host-order copies decoded from
 * the file's little-endian layout.
 */
export function parseFlowSeries(bytes: ArrayBuffer, network: FlowNetwork): FlowSeries {
  const out = new IssueCollector();
  const view = new DataView(bytes);
  const header = readFlowSeriesHeader(bytes);
  if (!header) throw new TypeError('flow-series.bin is shorter than its 16-byte header.');
  if (header.magic !== FLOW_SERIES_MAGIC) {
    out.add('magic', 'invalid-magic', `Expected magic "${FLOW_SERIES_MAGIC}", got "${header.magic}".`);
  }
  if (header.frameCount < 1) {
    out.add('frameCount', 'empty-series', 'A flow series must contain at least one frame.');
  }
  if (header.channelCount !== network.channels.length) {
    out.add('channelCount', 'channel-count-mismatch',
      `Binary has ${header.channelCount} columns; network declares ${network.channels.length}.`);
  }
  const sampleCount = network.sampleOffsets[network.sampleOffsets.length - 1] ?? 0;
  if (header.sampleCount !== sampleCount) {
    out.add('sampleCount', 'sample-count-mismatch',
      `Binary has ${header.sampleCount} samples; network axes sum to ${sampleCount}.`);
  }

  const valuesOffset = FLOW_SERIES_HEADER_BYTES + header.frameCount * 4;
  const valuesCount = header.frameCount * header.sampleCount * header.channelCount;
  const expectedBytes = valuesOffset + valuesCount * 4;
  if (bytes.byteLength < expectedBytes) {
    out.add('length', 'truncated', `Expected at least ${expectedBytes} bytes, got ${bytes.byteLength}.`);
  }
  const report = out.report();
  if (!report.ok) throw new TypeError(formatValidationIssues('Invalid flow series', report));

  // The header fixes little-endian; typed-array views would inherit the host
  // byte order and read every f32 wrong on a big-endian machine. Decode through
  // DataView and materialise host-order arrays instead — the copy is O(n) and
  // happens once at load, not per frame.
  const times = new Float32Array(header.frameCount);
  const values = new Float32Array(valuesCount);
  for (let frame = 0; frame < header.frameCount; frame += 1) {
    times[frame] = view.getFloat32(FLOW_SERIES_HEADER_BYTES + frame * 4, true);
  }
  for (let i = 0; i < valuesCount; i += 1) {
    values[i] = view.getFloat32(valuesOffset + i * 4, true);
  }
  let previous = -Infinity;
  for (let frame = 0; frame < header.frameCount; frame += 1) {
    const time = times[frame]!;
    if (!Number.isFinite(time)) out.add(`times[${frame}]`, 'invalid-time', 'Frame time must be finite.');
    else if (time <= previous) out.add(`times[${frame}]`, 'non-monotonic-time', 'Frame times must strictly increase.');
    previous = time;
  }
  for (let i = 0; i < values.length; i += 1) {
    if (!Number.isFinite(values[i]!)) {
      out.add(`values[${i}]`, 'invalid-value', 'All frame values must be finite.');
      break;
    }
  }
  const dataReport = out.report();
  if (!dataReport.ok) throw new TypeError(formatValidationIssues('Invalid flow series', dataReport));
  return { header, times, values };
}
