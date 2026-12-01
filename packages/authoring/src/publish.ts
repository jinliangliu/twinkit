/**
 * Publish preflight.
 *
 * Publishing is the only moment a draft becomes something another system will
 * trust, so it runs the same checks the runtime will run, plus the ones only
 * an editor can notice (two nodes racing for one part, a joint nobody feeds).
 * Nothing is written to disk here: the caller decides where the document goes.
 */
import { resolveAssets, type UnresolvedBinding } from '@twinkit/core';
import type { AssemblyDefinition, AssetManifest, ValidationReport } from '@twinkit/protocol';
import { validateAssemblyDefinition } from '@twinkit/protocol';

import { toDefinition, type AssemblyDraft } from './draft.js';

export interface PreflightWarning {
  code:
    | 'duplicate-asset-part'
    | 'ambiguous-asset'
    | 'unbound-joint'
    | 'joint-without-limits'
    | 'empty-assembly'
    | 'empty-motion'
    | 'motion-unknown-node'
    | 'motion-fixed-joint'
    | 'motion-out-of-limits';
  message: string;
  nodeId?: string;
}

export interface PreflightStats {
  nodes: number;
  joints: number;
  bindings: number;
  assets: number;
  triangles: number;
  /** Keyframes across every motion track; 0 when the document is static. */
  motionKeys: number;
}

export interface Preflight {
  definition: AssemblyDefinition;
  validation: ValidationReport;
  unresolved: UnresolvedBinding[];
  warnings: PreflightWarning[];
  stats: PreflightStats;
  ok: boolean;
}

export function bumpVersion(version: string, level: 'major' | 'minor' | 'patch' = 'minor'): string {
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(version);
  if (!match) throw new Error(`Cannot bump "${version}": expected a semver string like 1.0.0.`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (level === 'major') return `${major + 1}.0.0`;
  if (level === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function warningsFor(draft: AssemblyDraft, assets: Map<string, AssetManifest>): PreflightWarning[] {
  const warnings: PreflightWarning[] = [];
  if (draft.nodes.length === 0) {
    warnings.push({ code: 'empty-assembly', message: 'The assembly has no nodes yet.' });
  }

  const seenParts = new Map<string, string[]>();
  for (const node of draft.nodes) {
    const key = `${node.assetId}#${node.assetNodeId ?? ''}`;
    const existing = seenParts.get(key);
    if (existing) existing.push(node.id);
    else seenParts.set(key, [node.id]);
  }
  for (const [key, nodeIds] of seenParts) {
    if (nodeIds.length < 2) continue;
    warnings.push({
      code: 'duplicate-asset-part',
      message: `${nodeIds.join(', ')} all reference ${key.replace('#', ' / ')}. One GLB node cannot be rendered twice; remove the extra references or convert a copy of the part.`,
    });
  }

  for (const node of draft.nodes) {
    const asset = assets.get(node.assetId);
    if (asset && node.assetNodeId === undefined && asset.nodes.length > 1) {
      warnings.push({
        code: 'ambiguous-asset',
        nodeId: node.id,
        message: `"${node.id}" references a ${asset.nodes.length}-part asset without assetNodeId, so the whole document is instanced once per reference.`,
      });
    }
    if (node.constraint === 'fixed') continue;
    if (!node.dataBinding) {
      warnings.push({
        code: 'unbound-joint',
        nodeId: node.id,
        message: `"${node.id}" is a ${node.constraint} joint with no telemetry binding; it will never move in the twin.`,
      });
    }
    if (!node.limits) {
      warnings.push({
        code: 'joint-without-limits',
        nodeId: node.id,
        message: `"${node.id}" has no travel limits, so any incoming value is applied unchanged.`,
      });
    }
  }

  // Motion warnings are about the clip, not about a node being wired: a track
  // that drives a fixed part looks animated in the editor and does nothing in
  // the twin, which is exactly the kind of quiet no-op a preflight exists for.
  const motion = draft.motion;
  if (motion) {
    if (motion.tracks.length === 0) {
      warnings.push({
        code: 'empty-motion',
        message: 'The action sequence has no keyframes yet; add one to publish an action.',
      });
    }
    const byId = new Map(draft.nodes.map((node) => [node.id, node]));
    for (const track of motion.tracks) {
      const node = byId.get(track.nodeId);
      if (!node) {
        warnings.push({
          code: 'motion-unknown-node',
          nodeId: track.nodeId,
          message: `Action sequence drives "${track.nodeId}", which is not in the assembly.`,
        });
        continue;
      }
      if (node.constraint === 'fixed') {
        warnings.push({
          code: 'motion-fixed-joint',
          nodeId: node.id,
          message: `"${node.id}" has keyframes but no joint; the action sequence will not move it. Set a joint type first.`,
        });
        continue;
      }
      if (!node.limits) continue;
      const [min, max] = node.limits;
      const outside = track.keys.filter((key) => key.value < min || key.value > max);
      if (outside.length > 0) {
        warnings.push({
          code: 'motion-out-of-limits',
          nodeId: node.id,
          message: `"${node.id}" has ${outside.length} keyframe${outside.length === 1 ? '' : 's'} outside its ${min}…${max} travel; the pose will clamp and the motion will stall.`,
        });
      }
    }
  }

  return warnings;
}

export function preflight(draft: AssemblyDraft, manifests: readonly AssetManifest[] = []): Preflight {
  const definition = toDefinition(draft);
  const validation = validateAssemblyDefinition(definition);
  const resolution = resolveAssets(definition, manifests);
  const warnings = warningsFor(draft, resolution.assets);

  return {
    definition,
    validation,
    unresolved: resolution.unresolved,
    warnings,
    stats: {
      nodes: definition.nodes.length,
      joints: draft.nodes.filter((node) => node.constraint !== 'fixed').length,
      bindings: draft.nodes.filter((node) => Boolean(node.dataBinding)).length,
      assets: new Set(definition.nodes.map((node) => node.assetId)).size,
      triangles: resolution.triangleCount,
      motionKeys: draft.motion?.tracks.reduce((sum, track) => sum + track.keys.length, 0) ?? 0,
    },
    ok: validation.ok && resolution.unresolved.length === 0,
  };
}

/** Pretty, diff-friendly JSON with a trailing newline, like the pipeline writes. */
export function serializeDefinition(definition: AssemblyDefinition): string {
  return `${JSON.stringify(definition, null, 2)}\n`;
}

/** Thousands separators for counts shown to a person, never in the contract. */
export function formatCount(value: number): string {
  return new Intl.NumberFormat('en-US').format(value);
}

/** `1 joint`, `2 joints` — the status bar used to read `1 joints`. */
export function countLabel(value: number, noun: string): string {
  return `${formatCount(value)} ${noun}${value === 1 ? '' : 's'}`;
}

/** One-line verdict for logs and the status bar. */
export function describePreflight(result: Preflight): string {
  if (result.validation.ok && result.unresolved.length === 0) {
    const { nodes, joints, bindings, triangles } = result.stats;
    return `ready: ${countLabel(nodes, 'node')}, ${countLabel(joints, 'joint')}, ${countLabel(bindings, 'binding')}, ${countLabel(triangles, 'triangle')}`;
  }
  const reasons: string[] = [];
  if (!result.validation.ok) reasons.push(`${result.validation.issues.length} validation issues`);
  if (result.unresolved.length > 0) reasons.push(`${result.unresolved.length} unresolved assets`);
  return `blocked: ${reasons.join(', ')}`;
}
