/**
 * Diagnostic validation.
 *
 * `isAssemblyDefinition` answers "can the runtime trust this?". Agents and
 * editors need the next question: "what exactly is wrong, and where?".
 *
 * This module is the single source of truth: the boolean guards in `index.ts`
 * delegate here, so a definition that passes `validate` is exactly the set the
 * runtime accepts. No rule may be implemented twice.
 */
import type { AssemblyDefinition, AssetManifest } from './index.js';

export interface ValidationIssue {
  /** JSON pointer-ish path inside the document, e.g. `nodes[2].transform.rotation`. */
  path: string;
  /** Stable machine-readable code, e.g. `invalid-quaternion`. */
  code: string;
  /** Human/agent readable explanation. */
  message: string;
}

export interface ValidationReport {
  ok: boolean;
  issues: ValidationIssue[];
}

/** Caps the report so a garbage document cannot produce megabytes of issues. */
const MAX_ISSUES = 40;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const isVec3 = (value: unknown): boolean =>
  Array.isArray(value) && value.length === 3 && value.every(isNumber);

const isQuat = (value: unknown): boolean =>
  Array.isArray(value) && value.length === 4 && value.every(isNumber);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const SEMVER = /^[0-9]+[.][0-9]+[.][0-9]+$/;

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

  get count(): number {
    return this.issues.length;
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

/**
 * The closed key sets, kept in lockstep with
 * `schemas/assembly-definition.schema.json` (`additionalProperties: false`).
 *
 * They are exported because a document the schema rejects and this validator
 * accepts is a contract bug: `packages/protocol/test/schema-parity.test.mjs`
 * reads the schema file and fails when these lists and its `properties` diverge.
 */
export const ASSEMBLY_ROOT_KEYS = ['assemblyId', 'version', 'nodes', 'viewGroups', 'views', 'motion'] as const;
export const ASSEMBLY_NODE_KEYS = ['id', 'assetId', 'assetNodeId', 'parentId', 'transform', 'constraints'] as const;
export const ASSEMBLY_TRANSFORM_KEYS = ['position', 'rotation'] as const;
export const ASSEMBLY_CONSTRAINT_KEYS = ['type', 'axis', 'limits', 'pivot', 'dataBinding'] as const;

/** Report every key a closed object does not declare. */
function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  out: IssueCollector,
): void {
  const permitted = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!permitted.has(key)) {
      out.add(
        path === '' ? key : `${path}.${key}`,
        'unknown-field',
        `Unknown field "${key}"; the contract is closed. Remove it or add it to the schema first.`,
      );
    }
  }
}

/** Validate a document and collect every issue instead of stopping at the first. */
export function validateAssemblyDefinition(value: unknown): ValidationReport {
  const out = new IssueCollector();

  if (!isObject(value)) {
    out.add('', 'expected-object', 'An assembly definition must be a JSON object.');
    return out.report();
  }

  rejectUnknownKeys(value, ASSEMBLY_ROOT_KEYS, '', out);

  if (!isNonEmptyString(value['assemblyId'])) {
    out.add('assemblyId', 'missing-string', 'assemblyId must be a non-empty string.');
  }

  const version = value['version'];
  if (typeof version !== 'string' || !SEMVER.test(version)) {
    out.add('version', 'invalid-version', 'version must be a semver string such as "1.0.0".');
  }

  const nodes = value['nodes'];
  if (!Array.isArray(nodes)) {
    out.add('nodes', 'expected-array', 'nodes must be an array.');
    return out.report();
  }

  const structural = validateNodes(nodes, out) ? nodes : undefined;
  if (!structural) return out.report();

  // Cross-node rules only make sense once every node is structurally valid.
  const ids = new Set<string>();
  for (const [index, node] of structural.entries()) {
    const id = (node as Record<string, unknown>)['id'] as string;
    if (ids.has(id)) {
      out.add(`nodes[${index}].id`, 'duplicate-node-id', `Node id "${id}" is declared more than once.`);
    }
    ids.add(id);
  }

  const byId = new Map<string, Record<string, unknown>>();
  for (const node of structural) {
    const record = node as Record<string, unknown>;
    byId.set(record['id'] as string, record);
  }

  for (const [index, node] of structural.entries()) {
    const record = node as Record<string, unknown>;
    const parentId = record['parentId'];
    if (parentId !== undefined && !ids.has(parentId as string)) {
      out.add(
        `nodes[${index}].parentId`,
        'unknown-parent',
        `parentId "${String(parentId)}" does not match any node id.`,
      );
    }
  }

  // A cycle would make any parent-first walk hang, so it is a hard error.
  for (const [index, node] of structural.entries()) {
    const record = node as Record<string, unknown>;
    const seen = new Set<string>([record['id'] as string]);
    let parentId = record['parentId'] as string | undefined;
    while (parentId !== undefined) {
      if (seen.has(parentId)) {
        out.add(
          `nodes[${index}].parentId`,
          'cyclic-parent',
          `Node "${record['id'] as string}" is part of a parent cycle through "${parentId}".`,
        );
        break;
      }
      seen.add(parentId);
      parentId = byId.get(parentId)?.['parentId'] as string | undefined;
    }
  }

  const groups = value['viewGroups'];
  if (groups !== undefined) {
    if (!Array.isArray(groups)) out.add('viewGroups', 'expected-array', 'Expected inspection groups.');
    else {
      const groupIds = new Set<string>();
      const rootOf = (id: string): string => {
        const seen = new Set<string>();
        while (!seen.has(id)) {
          seen.add(id);
          const parent = byId.get(id)?.['parentId'];
          if (typeof parent !== 'string' || !byId.has(parent)) break;
          id = parent;
        }
        return id;
      };
      groups.forEach((group, i) => {
        const path = `viewGroups[${i}]`;
        if (!isObject(group)) { out.add(path, 'expected-object', 'Expected a group.'); return; }
        for (const key of Object.keys(group)) if (!['id', 'nodeIds'].includes(key)) out.add(`${path}.${key}`, 'unknown-field', 'Unknown group field.');
        if (!isNonEmptyString(group.id) || groupIds.has(String(group.id))) out.add(`${path}.id`, 'invalid-group-id', 'Expected a unique non-empty group id.');
        groupIds.add(String(group.id));
        const members = group.nodeIds;
        if (!Array.isArray(members) || !members.length) { out.add(`${path}.nodeIds`, 'empty-group', 'Expected non-empty node ids.'); return; }
        const roots = new Set<string>(); const seen = new Set<string>();
        for (const member of members) {
          if (typeof member !== 'string' || !ids.has(member) || seen.has(member)) out.add(`${path}.nodeIds`, 'invalid-member', 'Members must be distinct existing node ids.');
          else { roots.add(rootOf(member)); seen.add(member); }
        }
        if (roots.size > 1) out.add(`${path}.nodeIds`, 'mixed-roots', 'Group members must share one assembly root.');
      });
    }
  }
  validateViews(value['views'], out);
  validateMotion(value['motion'], ids, out);

  return out.report();
}

function validateViews(value: unknown, out: IssueCollector): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    out.add('views', 'expected-array', 'views must be an array.');
    return;
  }
  const ids = new Set<string>();
  const directions = new Set(['iso', 'front', 'back', 'left', 'right', 'top', 'bottom']);
  value.forEach((view, i) => {
    const path = `views[${i}]`;
    if (!isObject(view)) { out.add(path, 'expected-object', 'Expected a view object.'); return; }
    for (const key of Object.keys(view)) {
      if (!['id', 'target', 'label', 'camera'].includes(key)) out.add(`${path}.${key}`, 'unknown-field', 'Unknown view field.');
    }
    for (const key of ['id', 'target']) {
      if (!isNonEmptyString(view[key])) out.add(`${path}.${key}`, 'missing-string', 'Expected a non-empty string.');
    }
    if (typeof view['id'] === 'string') {
      if (ids.has(view['id'])) out.add(`${path}.id`, 'duplicate-view-id', 'View ids must be unique.');
      ids.add(view['id']);
    }
    const label = view['label'];
    if (label !== undefined) {
      if (!isObject(label)) out.add(`${path}.label`, 'expected-object', 'Expected localized labels.');
      else for (const [key, text] of Object.entries(label)) {
        if (!['en', 'zh'].includes(key) || !isNonEmptyString(text)) out.add(`${path}.label.${key}`, 'invalid-label', 'Expected en/zh non-empty strings.');
      }
    }
    const camera = view['camera'];
    if (camera === undefined) return;
    if (!isObject(camera)) { out.add(`${path}.camera`, 'expected-object', 'Expected a camera object.'); return; }
    for (const key of Object.keys(camera)) {
      if (!['view', 'yaw', 'pitch', 'framing', 'projection'].includes(key)) out.add(`${path}.camera.${key}`, 'unknown-field', 'Unknown camera field.');
    }
    if (camera.projection !== undefined && camera.projection !== 'perspective' && camera.projection !== 'orthographic') out.add(`${path}.camera.projection`, 'invalid-projection', 'Expected perspective or orthographic.');
    if (camera['view'] !== undefined && !directions.has(String(camera['view']))) out.add(`${path}.camera.view`, 'invalid-view', 'Unknown standard view.');
    for (const key of ['yaw', 'pitch', 'framing']) {
      const n = camera[key];
      if (n !== undefined && (!isNumber(n) || (key === 'pitch' && Math.abs(n) > 89.9) || (key === 'framing' && (n < 1 || n > 4)))) {
        out.add(`${path}.camera.${key}`, 'invalid-camera', 'Expected finite yaw, pitch within +/-89.9, or framing in [1,4].');
      }
    }
  });
}

const EASINGS = new Set(['linear', 'ease-in', 'ease-out', 'ease-in-out', 'step']);

/** Closed key sets for the motion clip, as `$defs.motion*` declares them. */
const MOTION_KEYS = ['id', 'name', 'duration', 'loop', 'tracks'] as const;
const MOTION_TRACK_KEYS = ['nodeId', 'keys'] as const;
const MOTION_KEYFRAME_KEYS = ['time', 'value', 'ease'] as const;

/**
 * A motion clip is only useful if every track points at a real node and every
 * key can be sampled. Out-of-range or unordered keys are rejected here rather
 * than in the player: a timeline that silently reorders itself is a timeline
 * that plays something the designer did not author.
 */
function validateMotion(value: unknown, nodeIds: ReadonlySet<string>, out: IssueCollector): void {
  if (value === undefined) return;
  if (!isObject(value)) {
    out.add('motion', 'expected-object', 'motion must be a JSON object when present.');
    return;
  }

  rejectUnknownKeys(value, MOTION_KEYS, 'motion', out);

  if (!isNonEmptyString(value['id'])) {
    out.add('motion.id', 'missing-string', 'motion.id must be a non-empty string.');
  }
  if (value['name'] !== undefined && typeof value['name'] !== 'string') {
    out.add('motion.name', 'invalid-string', 'motion.name must be a string when present.');
  }

  const duration = value['duration'];
  if (!isNumber(duration) || duration <= 0) {
    out.add('motion.duration', 'invalid-duration', 'motion.duration must be a positive number of seconds.');
    return;
  }

  const loop = value['loop'];
  if (loop !== undefined && loop !== 'once' && loop !== 'loop' && loop !== 'pingpong') {
    out.add('motion.loop', 'invalid-loop', 'motion.loop must be "once", "loop" or "pingpong".');
  }

  const tracks = value['tracks'];
  if (!Array.isArray(tracks)) {
    out.add('motion.tracks', 'expected-array', 'motion.tracks must be an array.');
    return;
  }

  const seenNodes = new Set<string>();
  for (const [index, track] of tracks.entries()) {
    const path = `motion.tracks[${index}]`;
    if (!isObject(track)) {
      out.add(path, 'expected-object', 'Each track must be a JSON object.');
      continue;
    }

    rejectUnknownKeys(track, MOTION_TRACK_KEYS, path, out);

    const nodeId = track['nodeId'];
    if (!isNonEmptyString(nodeId)) {
      out.add(`${path}.nodeId`, 'missing-string', 'nodeId must name the node the track drives.');
      continue;
    }
    if (!nodeIds.has(nodeId)) {
      out.add(`${path}.nodeId`, 'unknown-node', `nodeId "${nodeId}" does not match any node id.`);
    } else if (seenNodes.has(nodeId)) {
      out.add(`${path}.nodeId`, 'duplicate-motion-node', `"${nodeId}" has more than one track; merge their keys.`);
    }
    seenNodes.add(nodeId);

    const keys = track['keys'];
    if (!Array.isArray(keys) || keys.length === 0) {
      out.add(`${path}.keys`, 'empty-keys', 'Each track needs at least one keyframe.');
      continue;
    }

    let previous = -Infinity;
    for (const [keyIndex, key] of keys.entries()) {
      const keyPath = `${path}.keys[${keyIndex}]`;
      if (!isObject(key)) {
        out.add(keyPath, 'expected-object', 'Each keyframe must be a JSON object.');
        continue;
      }
      rejectUnknownKeys(key, MOTION_KEYFRAME_KEYS, keyPath, out);
      const time = key['time'];
      if (!isNumber(time) || time < 0) {
        out.add(`${keyPath}.time`, 'invalid-time', 'time must be a finite number of seconds >= 0.');
      } else if (time > duration) {
        out.add(`${keyPath}.time`, 'time-outside-clip', `time ${time}s is past the clip's ${duration}s duration.`);
      } else if (time <= previous) {
        out.add(
          `${keyPath}.time`,
          'unordered-key',
          'Keyframe times must strictly increase within a track; a repeated instant is ambiguous.',
        );
      } else {
        previous = time;
      }

      if (!isNumber(key['value'])) {
        out.add(`${keyPath}.value`, 'invalid-value', 'value must be a finite joint value (degrees or metres).');
      }
      const ease = key['ease'];
      if (ease !== undefined && (typeof ease !== 'string' || !EASINGS.has(ease))) {
        out.add(
          `${keyPath}.ease`,
          'invalid-easing',
          'ease must be one of "linear", "ease-in", "ease-out", "ease-in-out" or "step".',
        );
      }
    }
  }
}

/** Returns false when at least one node failed a structural rule. */
function validateNodes(nodes: unknown[], out: IssueCollector): boolean {
  let ok = true;
  for (const [index, node] of nodes.entries()) {
    const path = `nodes[${index}]`;
    if (!isObject(node)) {
      out.add(path, 'expected-object', 'Each node must be a JSON object.');
      ok = false;
      continue;
    }

    rejectUnknownKeys(node, ASSEMBLY_NODE_KEYS, path, out);

    if (!isNonEmptyString(node['id'])) {
      out.add(`${path}.id`, 'missing-string', 'id must be a non-empty string.');
      ok = false;
    }
    if (!isNonEmptyString(node['assetId'])) {
      out.add(`${path}.assetId`, 'missing-string', 'assetId must be a non-empty string.');
      ok = false;
    }
    if (node['assetNodeId'] !== undefined && !isNonEmptyString(node['assetNodeId'])) {
      out.add(
        `${path}.assetNodeId`,
        'invalid-string',
        'assetNodeId must be a non-empty string when present.',
      );
      ok = false;
    }
    if (node['parentId'] !== undefined && typeof node['parentId'] !== 'string') {
      out.add(`${path}.parentId`, 'invalid-string', 'parentId must be a string when present.');
      ok = false;
    }

    const transform = node['transform'];
    if (!isObject(transform)) {
      out.add(`${path}.transform`, 'expected-object', 'transform must declare position and rotation.');
      ok = false;
    } else {
      rejectUnknownKeys(transform, ASSEMBLY_TRANSFORM_KEYS, `${path}.transform`, out);
      if (!isVec3(transform['position'])) {
        out.add(
          `${path}.transform.position`,
          'invalid-vector',
          'position must be three finite numbers in metres, e.g. [0, 0, 0].',
        );
        ok = false;
      }
      if (!isQuat(transform['rotation'])) {
        out.add(
          `${path}.transform.rotation`,
          'invalid-quaternion',
          'rotation must be four finite numbers [x, y, z, w]; the identity is [0, 0, 0, 1].',
        );
        ok = false;
      }
    }

    const constraints = node['constraints'];
    if (constraints !== undefined) {
      if (!Array.isArray(constraints)) {
        out.add(`${path}.constraints`, 'expected-array', 'constraints must be an array when present.');
        ok = false;
      } else {
        // The solver drives exactly one joint per node (`findJointConstraint`
        // returns the first match). A second non-fixed constraint would be
        // silently ignored, so a document that declares one is a document the
        // author believes does something it does not.
        const active = constraints.filter(
          (constraint) => isObject(constraint) && constraint['type'] !== 'fixed',
        );
        if (active.length > 1) {
          out.add(
            `${path}.constraints`,
            'multiple-active-constraints',
            `This node declares ${active.length} non-fixed constraints; only one can drive it. Keep one and model the other joint on its own node.`,
          );
          ok = false;
        }
        if (!validateConstraints(constraints, `${path}.constraints`, out)) {
          ok = false;
        }
      }
    }
  }
  return ok;
}

function validateConstraints(constraints: unknown[], basePath: string, out: IssueCollector): boolean {
  let ok = true;
  for (const [index, constraint] of constraints.entries()) {
    const path = `${basePath}[${index}]`;
    if (!isObject(constraint)) {
      out.add(path, 'expected-object', 'Each constraint must be a JSON object.');
      ok = false;
      continue;
    }

    rejectUnknownKeys(constraint, ASSEMBLY_CONSTRAINT_KEYS, path, out);

    const type = constraint['type'];
    if (type !== 'fixed' && type !== 'revolute' && type !== 'prismatic') {
      out.add(
        `${path}.type`,
        'invalid-constraint-type',
        'type must be one of "fixed", "revolute" or "prismatic".',
      );
      ok = false;
    }
    if (!isVec3(constraint['axis'])) {
      out.add(`${path}.axis`, 'invalid-vector', 'axis must be a local-space unit vector, e.g. [0, 1, 0].');
      ok = false;
    }

    const limits = constraint['limits'];
    if (limits !== undefined) {
      const pair: unknown[] | undefined = Array.isArray(limits) ? limits : undefined;
      const min = pair?.[0];
      const max = pair?.[1];
      const valid = pair !== undefined && pair.length === 2 && isNumber(min) && isNumber(max) && min <= max;
      if (!valid) {
        out.add(
          `${path}.limits`,
          'invalid-limits',
          'limits must be [min, max] with two finite numbers and min <= max.',
        );
        ok = false;
      }
    }

    const pivot = constraint['pivot'];
    if (pivot !== undefined && !isVec3(pivot)) {
      out.add(
        `${path}.pivot`,
        'invalid-vector',
        'pivot must be a point in the part\'s own geometry frame, e.g. [0, 0.4, 0].',
      );
      ok = false;
    }

    const binding = constraint['dataBinding'];
    if (binding !== undefined && !isNonEmptyString(binding)) {
      out.add(
        `${path}.dataBinding`,
        'invalid-string',
        'dataBinding must be a non-empty signal path such as "PLC.valve_01_status".',
      );
      ok = false;
    }
  }
  return ok;
}

/** Validate an asset sidecar produced by the conversion pipeline. */
export function validateAssetManifest(value: unknown): ValidationReport {
  const out = new IssueCollector();

  if (!isObject(value)) {
    out.add('', 'expected-object', 'An asset manifest must be a JSON object.');
    return out.report();
  }

  if (value['schemaVersion'] !== 1) {
    out.add('schemaVersion', 'unsupported-version', 'schemaVersion must be 1.');
  }
  if (!isNonEmptyString(value['assetId'])) {
    out.add('assetId', 'missing-string', 'assetId must be a non-empty string.');
  }
  const version = value['version'];
  if (typeof version !== 'string' || !SEMVER.test(version)) {
    out.add('version', 'invalid-version', 'version must be a semver string such as "1.0.0".');
  }
  if (value['displayName'] !== undefined && typeof value['displayName'] !== 'string') {
    out.add('displayName', 'invalid-string', 'displayName must be a string when present.');
  }
  if (value['units'] !== 'm') {
    out.add('units', 'invalid-units', 'units must be "m"; the pipeline normalizes metres.');
  }
  if (!isNonEmptyString(value['rootId'])) {
    out.add('rootId', 'missing-string', 'rootId must point at an existing node id.');
  }
  const triangleCount = value['triangleCount'];
  if (!Number.isInteger(triangleCount) || (triangleCount as number) < 0) {
    out.add('triangleCount', 'invalid-count', 'triangleCount must be an integer >= 0.');
  }

  const glb = value['glb'];
  if (!isObject(glb)) {
    out.add('glb', 'expected-object', 'glb must declare uri and bytes.');
  } else {
    if (!isNonEmptyString(glb['uri'])) {
      out.add('glb.uri', 'missing-string', 'glb.uri must be a non-empty relative path.');
    }
    if (!Number.isInteger(glb['bytes']) || (glb['bytes'] as number) < 1) {
      out.add('glb.bytes', 'invalid-count', 'glb.bytes must be an integer >= 1.');
    }
  }

  const source = value['source'];
  if (!isObject(source)) {
    out.add('source', 'expected-object', 'source must declare type and name.');
  } else {
    if (source['type'] !== 'step' && source['type'] !== 'gltf') {
      out.add('source.type', 'invalid-source-type', 'source.type must be "step" or "gltf".');
    }
    if (!isNonEmptyString(source['name'])) {
      out.add('source.name', 'missing-string', 'source.name must be the original file name.');
    }
  }

  if (value['bounds'] !== undefined) {
    const bounds = value['bounds'];
    if (!isObject(bounds) || !isVec3(bounds['min']) || !isVec3(bounds['max'])) {
      out.add('bounds', 'invalid-bounds', 'bounds must declare min and max as three finite numbers.');
    }
  }

  validateAnchors(value['anchors'], out);

  const nodes = value['nodes'];
  if (!Array.isArray(nodes) || nodes.length === 0) {
    out.add('nodes', 'empty-nodes', 'nodes must contain at least the root node.');
    return out.report();
  }

  const ids = new Set<string>();
  let structural = true;
  for (const [index, node] of nodes.entries()) {
    const path = `nodes[${index}]`;
    if (!isObject(node)) {
      out.add(path, 'expected-object', 'Each node must be a JSON object.');
      structural = false;
      continue;
    }
    if (!isNonEmptyString(node['id'])) {
      out.add(`${path}.id`, 'missing-string', 'id must be a stable non-empty string.');
      structural = false;
    } else if (ids.has(node['id'])) {
      out.add(`${path}.id`, 'duplicate-node-id', `Node id "${node['id']}" is declared more than once.`);
      structural = false;
    } else {
      ids.add(node['id']);
    }
    if (node['name'] !== undefined && typeof node['name'] !== 'string') {
      out.add(`${path}.name`, 'invalid-string', 'name must be the original CAD display name.');
      structural = false;
    }
    if (node['parentId'] !== undefined && typeof node['parentId'] !== 'string') {
      out.add(`${path}.parentId`, 'invalid-string', 'parentId must be a string when present.');
      structural = false;
    }
    if (node['kind'] !== 'assembly' && node['kind'] !== 'part') {
      out.add(`${path}.kind`, 'invalid-kind', 'kind must be "assembly" or "part".');
      structural = false;
    }
    if (node['meshIndex'] !== null && !Number.isInteger(node['meshIndex'])) {
      out.add(`${path}.meshIndex`, 'invalid-mesh-index', 'meshIndex must be an integer or null.');
      structural = false;
    }
    if (node['pivot'] !== undefined && !isVec3(node['pivot'])) {
      out.add(`${path}.pivot`, 'invalid-vector', 'pivot must be a point in the node\'s geometry frame.');
      structural = false;
    }
    const transform = node['transform'];
    if (!Array.isArray(transform) || transform.length !== 16 || !transform.every(isNumber)) {
      out.add(
        `${path}.transform`,
        'invalid-matrix',
        'transform must be a column-major 4x4 matrix (16 finite numbers).',
      );
      structural = false;
    }
  }

  if (!structural) return out.report();

  for (const [index, node] of nodes.entries()) {
    const parentId = (node as Record<string, unknown>)['parentId'];
    if (parentId !== undefined && !ids.has(parentId as string)) {
      out.add(
        `nodes[${index}].parentId`,
        'unknown-parent',
        `parentId "${String(parentId)}" does not match any node id.`,
      );
    }
  }

  const rootId = value['rootId'];
  if (isNonEmptyString(rootId) && !ids.has(rootId)) {
    out.add('rootId', 'unknown-root', `rootId "${rootId}" does not match any node id.`);
  }

  // An anchor attached to a node that does not exist is unreachable, which is
  // worse than a missing anchor: it looks like the part has a mount point.
  const anchors = value['anchors'];
  if (Array.isArray(anchors)) {
    for (const [index, anchor] of anchors.entries()) {
      if (!isObject(anchor)) continue;
      const nodeId = anchor['nodeId'];
      if (isNonEmptyString(nodeId) && !ids.has(nodeId)) {
        out.add(
          `anchors[${index}].nodeId`,
          'unknown-node',
          `nodeId "${nodeId}" does not match any node id.`,
        );
      }
    }
  }

  return out.report();
}

/**
 * Anchors are optional; when present they are what snapping places a part
 * against. A zero axis is rejected because it means the exporter wrote a
 * placeholder, and a duplicate id would make `snap to face_+y` ambiguous.
 */
function validateAnchors(value: unknown, out: IssueCollector): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    out.add('anchors', 'expected-array', 'anchors must be an array when present.');
    return;
  }

  const ids = new Set<string>();
  for (const [index, anchor] of value.entries()) {
    const path = `anchors[${index}]`;
    if (!isObject(anchor)) {
      out.add(path, 'expected-object', 'Each anchor must be a JSON object.');
      continue;
    }
    if (!isNonEmptyString(anchor['id'])) {
      out.add(`${path}.id`, 'missing-string', 'id must be a stable non-empty string.');
    } else if (ids.has(anchor['id'])) {
      out.add(`${path}.id`, 'duplicate-anchor-id', `Anchor id "${anchor['id']}" is declared more than once.`);
    } else {
      ids.add(anchor['id']);
    }
    if (!isNonEmptyString(anchor['nodeId'])) {
      out.add(`${path}.nodeId`, 'missing-string', 'nodeId must name the manifest node the anchor belongs to.');
    }
    if (anchor['kind'] !== 'mount' && anchor['kind'] !== 'center') {
      out.add(`${path}.kind`, 'invalid-kind', 'kind must be "mount" or "center".');
    }
    if (!isVec3(anchor['position'])) {
      out.add(`${path}.position`, 'invalid-vec3', 'position must be three finite numbers.');
    }
    if (!isVec3(anchor['axis'])) {
      out.add(`${path}.axis`, 'invalid-vec3', 'axis must be three finite numbers.');
    } else {
      const [x, y, z] = anchor['axis'] as number[];
      if (Math.hypot(x ?? 0, y ?? 0, z ?? 0) < 1e-6) {
        out.add(`${path}.axis`, 'zero-axis', 'axis must not be the zero vector.');
      }
    }
    if (anchor['derived'] !== undefined && typeof anchor['derived'] !== 'boolean') {
      out.add(`${path}.derived`, 'invalid-boolean', 'derived must be a boolean when present.');
    }
    if (anchor['name'] !== undefined && typeof anchor['name'] !== 'string') {
      out.add(`${path}.name`, 'invalid-string', 'name must be a string when present.');
    }
    if (anchor['socket'] !== undefined) {
      if (!isObject(anchor['socket'])) {
        out.add(`${path}.socket`, 'expected-object', 'socket must be an object when present.');
      } else {
        const socket = anchor['socket'] as Record<string, unknown>;
        if (typeof socket['radius'] !== 'number' || !Number.isFinite(socket['radius']) || socket['radius'] <= 0) {
          out.add(`${path}.socket.radius`, 'invalid-number', 'socket radius must be a positive finite number of metres.');
        }
        if (socket['role'] !== 'port' && socket['role'] !== 'plug') {
          out.add(`${path}.socket.role`, 'invalid-role', 'socket role must be "port" or "plug".');
        }
        if (socket['depth'] !== undefined
          && (typeof socket['depth'] !== 'number' || !Number.isFinite(socket['depth']) || socket['depth'] <= 0)) {
          out.add(`${path}.socket.depth`, 'invalid-number', 'socket depth must be a positive finite number of metres when present.');
        }
      }
    }
  }
}

/** One-line-per-issue summary used by thrown errors and CLI output. */
export function formatValidationIssues(label: string, report: ValidationReport): string {
  const count = report.issues.length;
  const lines = [ `${label} does not match the protocol contract (${count} issue${count === 1 ? '' : 's'}):` ];
  for (const issue of report.issues.slice(0, 6)) {
    lines.push(`  - ${issue.path || '<root>'}: ${issue.message}`);
  }
  if (count > 6) lines.push(`  ... and ${count - 6} more.`);
  return lines.join('\n');
}
