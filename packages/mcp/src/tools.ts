/**
 * MCP tool surface.
 *
 * Design rules, in order of importance:
 * 1. Nothing here actuates equipment. The server has no PLC/OPC-UA client and
 *    no outbound network code; control intents are *drafted* for approval.
 * 2. Simulation state lives in memory for the session and is labelled as such.
 * 3. Every mutating tool is idempotent: the same call twice yields the same
 *    pose, because poses are derived from the authored transform.
 * 4. File access is confined to the workspace root by `TwinWorkspace`.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  axisAngleToQuaternion,
  boundsCenter,
  boundsRadius,
  composeLocalMatrix,
  findJointConstraint,
  geodeticToEcef,
  multiplyQuaternion,
  normalizeAxis,
  normalizeHeading,
  northInScene,
  type AuthoredPose,
  type SceneNode,
} from '@twinkit/core';
import {
  isControlRequestPayload,
  validateAssemblyDefinition,
  type Quat,
  type Site,
  type Vec3,
} from '@twinkit/protocol';
import { z } from 'zod';

import { SAFETY_POSTURE } from './safety.js';
import type { RuntimeSession, TwinWorkspace } from './workspace.js';

const execFileAsync = promisify(execFile);

const CONVERT_TIMEOUT_MS = 15 * 60 * 1000;

export interface ToolOptions {
  /** Enables twinkit_convert_step. Disable on shared machines. */
  allowConvert: boolean;
}

interface ToolResponse {
  /** Lets the result satisfy the SDK's `CallToolResult` index signature. */
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const toPosix = (value: string): string => value.split(path.sep).join('/');

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const json = (payload: unknown): ToolResponse => ({
  content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
});

const failure = (error: unknown): ToolResponse => ({
  content: [{ type: 'text', text: JSON.stringify({ error: messageOf(error) }, null, 2) }],
  isError: true,
});

async function guard(run: () => Promise<unknown> | unknown): Promise<ToolResponse> {
  try {
    return json(await run());
  } catch (error) {
    return failure(error);
  }
}

const vec3Schema = z.tuple([z.number(), z.number(), z.number()]);
const quatSchema = z.tuple([z.number(), z.number(), z.number(), z.number()]);

function describeNode(node: SceneNode, authored?: AuthoredPose): Record<string, unknown> {
  const constraint = findJointConstraint(node);
  return {
    nodeId: node.id,
    parentId: node.parentId ?? null,
    assetId: node.assetId,
    assetNodeId: node.assetNodeId ?? null,
    position: node.position,
    authoredPosition: authored?.position ?? node.position,
    authoredRotation: authored?.rotation ?? node.rotation,
    rotation: node.rotation,
    jointValue: node.jointValue,
    joint: constraint
      ? {
          type: constraint.type,
          axis: constraint.axis,
          limits: constraint.limits ?? null,
          dataBinding: constraint.dataBinding ?? null,
        }
      : null,
  };
}

function assemblyReport(session: RuntimeSession): Record<string, unknown> {
  const { runtime } = session;
  const { definition } = runtime;
  const resolution = runtime.assetResolution;

  const signals = new Map<string, Set<string>>();
  for (const node of definition.nodes) {
    for (const constraint of node.constraints ?? []) {
      if (!constraint.dataBinding) continue;
      const set = signals.get(constraint.dataBinding) ?? new Set<string>();
      set.add(node.id);
      signals.set(constraint.dataBinding, set);
    }
  }

  const assetIds = [...new Set(definition.nodes.map((node) => node.assetId))];
  const bounds = runtime.bounds;

  return {
    assemblyId: definition.assemblyId,
    version: definition.version,
    source: session.source,
    openedAt: session.openedAt,
    ready: resolution.unresolved.length === 0,
    stats: {
      nodes: definition.nodes.length,
      roots: definition.nodes.filter((node) => node.parentId === undefined).length,
      joints: definition.nodes.filter((node) =>
        (node.constraints ?? []).some((constraint) => constraint.type !== 'fixed'),
      ).length,
      signals: signals.size,
      assets: assetIds.length,
      triangleCount: resolution.triangleCount,
    },
    assets: assetIds.map((assetId) => {
      const manifest = resolution.assets.get(assetId);
      return manifest
        ? {
            assetId,
            version: manifest.version,
            displayName: manifest.displayName ?? null,
            triangleCount: manifest.triangleCount,
            nodeCount: manifest.nodes.length,
          }
        : { assetId, missing: true };
    }),
    bindings: resolution.bindings.map((binding) => ({
      nodeId: binding.nodeId,
      assetId: binding.assetId,
      assetNodeId: binding.assetNodeId ?? null,
      glbNode: runtime.assetNodeName(binding.nodeId) ?? null,
    })),
    unresolved: resolution.unresolved,
    signals: [...signals.entries()].map(([signal, nodeIds]) => ({ signal, nodeIds: [...nodeIds] })),
    bounds: bounds ?? null,
    boundsCenter: bounds ? boundsCenter(bounds) : null,
    boundsRadius: bounds ? boundsRadius(bounds) : null,
    site: describeSite(definition.site),
    nodes: definition.nodes.map((node) => {
      const scene = runtime.scene.find((candidate) => candidate.id === node.id);
      return scene
        ? describeNode(scene, runtime.authoredPoseOf(node.id))
        : { nodeId: node.id, missing: true };
    }),
    warnings: session.warnings,
  };
}

/**
 * A site, translated into the things an agent would otherwise have to compute.
 *
 * Four numbers are a poor answer to "where is this pump": the caller wants a
 * compass point, a place on the globe it can hand to a map, and which way the
 * equipment's own axes point. All three are derived here, from the same `geo`
 * module the renderer uses, so an agent and the viewport cannot disagree.
 */
function describeSite(site: Site | undefined): Record<string, unknown> | null {
  if (!site) return null;
  const ecef = geodeticToEcef(site);
  const north = northInScene(site.heading);
  return {
    latitude: site.latitude,
    longitude: site.longitude,
    height: site.height,
    heading: site.heading,
    // How a person would say it out loud. A tenth of a degree, because 137.5
    // rounded to 138 is a different bearing from the one that was typed.
    compass: COMPASS_POINTS[Math.round(normalizeHeading(site.heading) / 45) % 8],
    facing: `the scene's -Z axis points ${Math.round(site.heading * 10) / 10}° true`,
    ecef: ecef.map((value) => Math.round(value * 1000) / 1000),
    // The unit vector to draw a north needle along, in the assembly's own frame.
    northInScene: north.map((value) => Math.round(value * 1e6) / 1e6),
  };
}

const COMPASS_POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

/** Locate `<repo>/scripts/convert.js` from either `src/` or `dist/`. */
function findConverterScript(): string | undefined {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(directory, 'scripts', 'convert.js');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return undefined;
}

export function registerTools(server: McpServer, workspace: TwinWorkspace, options: ToolOptions): void {
  server.registerTool(
    'twinkit_workspace_summary',
    {
      title: 'Describe the TwinKit workspace',
      description:
        'List the assembly definitions and asset manifests indexed under the workspace root, report files that failed to load, and state the safety posture. Call this first to learn what exists.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      guard(() => ({
        ...workspace.summary(),
        safety: SAFETY_POSTURE,
        capabilities: { convertStep: options.allowConvert, controlTransport: 'none' },
      })),
  );

  server.registerTool(
    'twinkit_list_assets',
    {
      title: 'List asset manifests',
      description:
        'List every asset in the library: assetId, version, triangle count, node count, GLB size and whether the GLB file exists. Use the assetId with twinkit_inspect_asset.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => guard(() => ({ assets: workspace.listAssets().map((record) => workspace.summarizeAsset(record)) })),
  );

  server.registerTool(
    'twinkit_inspect_asset',
    {
      title: 'Inspect one asset manifest',
      description:
        'Return the full manifest for one asset, including the STEP/glTF node tree. Use the node "id" (stable) or "name" (original CAD name) as AssemblyNode.assetNodeId.',
      inputSchema: {
        assetId: z.string().describe('Asset id declared by the manifest, e.g. "lib_valve_demo_v1".'),
        includeNodes: z.boolean().default(true).describe('Set false for a summary without the node tree.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ assetId, includeNodes }) =>
      guard(() => {
        const record = workspace.getAsset(assetId);
        const { manifest } = record;
        return {
          ...workspace.summarizeAsset(record),
          displayName: manifest.displayName ?? null,
          units: manifest.units,
          rootId: manifest.rootId,
          glb: { ...manifest.glb, exists: record.glbExists, file: record.glbFile ?? null },
          source: manifest.source,
          compression: manifest.compression ?? null,
          bounds: manifest.bounds ?? null,
          nodeCount: manifest.nodes.length,
          ...(includeNodes ? { nodes: manifest.nodes } : {}),
        };
      }),
  );

  server.registerTool(
    'twinkit_validate_definition',
    {
      title: 'Validate an assembly definition',
      description:
        'Validate an inline Assembly_Definition document against the protocol contract and return every issue with a JSON path, so a bad quaternion or a dangling parentId is reported precisely instead of failing at load time.',
      inputSchema: {
        definition: z.record(z.unknown()).describe('The full definition object, not a path.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ definition }) =>
      guard(() => {
        const report = validateAssemblyDefinition(definition);
        if (!report.ok) return { ok: false, issues: report.issues };

        const value = definition as {
          nodes: Array<{ id: string; constraints?: Array<{ dataBinding?: string }> }>;
        };
        const signals = new Set<string>();
        for (const node of value.nodes) {
          for (const constraint of node.constraints ?? []) {
            if (constraint.dataBinding) signals.add(constraint.dataBinding);
          }
        }
        return {
          ok: true,
          issues: [],
          stats: { nodes: value.nodes.length, signals: [...signals] },
        };
      }),
  );

  server.registerTool(
    'twinkit_open_assembly',
    {
      title: 'Open an assembly for simulation',
      description:
        'Validate a definition, resolve every node against the asset library, build the scene graph and make it the active assembly for joint and telemetry tools. Returns bindings, unresolved references and the measured bounds. Provide exactly one of assemblyId (already indexed), file (path inside the workspace) or definition (inline).',
      inputSchema: {
        assemblyId: z.string().optional().describe('Id of an assembly already indexed in the workspace.'),
        file: z.string().optional().describe('Workspace-relative path to a definition JSON file.'),
        definition: z.record(z.unknown()).optional().describe('Inline definition document.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ assemblyId, file, definition }) =>
      guard(async () => {
        const session = await workspace.openAssembly({ assemblyId, file, definition });
        return assemblyReport(session);
      }),
  );

  server.registerTool(
    'twinkit_read_joints',
    {
      title: 'Read joint state',
      description:
        'Return the current simulated joint value (degrees for revolute, metres for prismatic), local position, local rotation quaternion and local matrix for every node of the active assembly. Read-only: it reports state, it does not move anything.',
      inputSchema: {
        assemblyId: z.string().optional().describe('Defaults to the active assembly.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ assemblyId }) =>
      guard(() => {
        const session = workspace.requireSession(assemblyId);
        return {
          assemblyId: session.assemblyId,
          nodes: session.runtime.scene.map((node) => {
            const pose = describeNode(node, session.runtime.authoredPoseOf(node.id));
            return {
              ...pose,
              localMatrix: node.localMatrix ?? null,
            };
          }),
        };
      }),
  );

  server.registerTool(
    'twinkit_set_joint',
    {
      title: 'Set a joint value',
      description:
        'Move one joint to an absolute value, clamped to its declared limits: degrees for a revolute joint, metres for a prismatic one. The pose is derived from the authored transform, so repeating the call is idempotent. In-memory simulation only.',
      inputSchema: {
        nodeId: z.string().describe('Assembly node id, e.g. "valve_handwheel_01".'),
        value: z.number().describe('Absolute joint value: degrees for revolute, metres for prismatic.'),
        axis: vec3Schema
          .optional()
          .describe('Local axis override; omit to use the constraint axis. Also moves a node that has no constraint.'),
        assemblyId: z.string().optional().describe('Defaults to the active assembly.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ nodeId, value, axis, assemblyId }) =>
      guard(() => {
        const session = workspace.requireSession(assemblyId);
        const node = session.runtime.scene.find((candidate) => candidate.id === nodeId);
        if (!node) {
          throw new Error(
            `Unknown node "${nodeId}". Nodes: ${session.runtime.scene.map((item) => item.id).join(', ')}.`,
          );
        }

        const constraint = findJointConstraint(node);
        if (!constraint && !axis) {
          throw new Error(
            `Node "${nodeId}" has no joint constraint. Pass axis to move it explicitly.`,
          );
        }

        // Delegated to the runtime so the MCP tool, the example and the
        // published runtime all pose a joint with the same code path.
        const pose = session.runtime.poseNode(nodeId, value, axis);

        return {
          assemblyId: session.assemblyId,
          nodeId,
          requestedValue: value,
          ...pose,
          simulation: true,
        };
      }),
  );

  server.registerTool(
    'twinkit_simulate_telemetry',
    {
      title: 'Feed a simulated telemetry frame',
      description:
        'Apply a fabricated telemetry value to every node bound to a signal (for example "PLC.valve_01_status"), pose them and return what moved. This is a simulation frame: it does not come from, or go to, any equipment.',
      inputSchema: {
        signal: z.string().describe('Signal path as declared in constraints[].dataBinding.'),
        value: z
          .number()
          .describe('Simulated engineering value in the joint unit: degrees for revolute, metres for prismatic.'),
        ts: z.number().optional().describe('Epoch milliseconds; defaults to now.'),
        assemblyId: z.string().optional().describe('Defaults to the active assembly.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ signal, value, ts, assemblyId }) =>
      guard(() => {
        const session = workspace.requireSession(assemblyId);
        const payload = { type: 'telemetry' as const, signal, value, ts: ts ?? Date.now() };
        const targets = session.runtime.applyTelemetry(payload);

        // `applyTelemetry` already posed every joint, so this only reports
        // what moved rather than recomputing it.
        const moved = targets.map((node) => {
          const constraint = findJointConstraint(node);
          return {
            nodeId: node.id,
            jointValue: node.jointValue,
            position: node.position,
            rotation: node.rotation,
            localMatrix: node.localMatrix ?? null,
            posed: constraint?.type === 'revolute' || constraint?.type === 'prismatic',
          };
        });

        return {
          simulation: true,
          note: 'Simulated frame; no data left this process.',
          assemblyId: session.assemblyId,
          signal,
          value,
          ts: payload.ts,
          moved,
          ...(targets.length === 0
            ? { warning: `No node in "${session.assemblyId}" binds to signal "${signal}".` }
            : {}),
        };
      }),
  );

  server.registerTool(
    'twinkit_draft_control_request',
    {
      title: 'Draft a control request',
      description:
        'Build a protocol-shaped control request (type, nodeId, command, value, nonce) for a human or backend to approve. Nothing is transmitted: the result always reports transmitted=false and requiresApproval=true. Use it to show what a command would look like, never as a way to operate equipment.',
      inputSchema: {
        nodeId: z.string().describe('Assembly node id that would receive the command.'),
        value: z.number().describe('Requested angle in degrees (setAngle) or offset in metres (setPosition).'),
        command: z.enum(['setAngle', 'setPosition']).default('setAngle'),
        reason: z.string().optional().describe('Why the command is proposed; echoed back for the audit trail.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ nodeId, value, command, reason }) =>
      guard(() => {
        const session = workspace.requireSession();
        const node = session.runtime.scene.find((candidate) => candidate.id === nodeId);
        if (!node) {
          throw new Error(
            `Unknown node "${nodeId}". Nodes: ${session.runtime.scene.map((item) => item.id).join(', ')}.`,
          );
        }

        const warnings: string[] = [];
        const constraint = findJointConstraint(node);
        if (!constraint) {
          warnings.push(`Node "${nodeId}" has no joint constraint; a backend must decide whether the command is legal.`);
        }
        if (command === 'setAngle' && constraint?.type === 'prismatic') {
          warnings.push(`Node "${nodeId}" is prismatic; setAngle does not describe its motion.`);
        }
        if (command === 'setPosition' && constraint?.type === 'revolute') {
          warnings.push(`Node "${nodeId}" is revolute; setPosition does not describe its motion.`);
        }
        if (constraint?.limits) {
          const [min, max] = constraint.limits;
          if (value < min || value > max) {
            warnings.push(`Value ${value} is outside the declared limits [${min}, ${max}]; expect a rejection.`);
          }
        }

        const payload = {
          type: 'control.request' as const,
          nodeId,
          command,
          value,
          nonce: randomUUID(),
        };

        if (!isControlRequestPayload(payload)) {
          throw new Error('Drafted payload failed protocol validation; this is a TwinKit bug.');
        }

        return {
          payload,
          transmitted: false,
          requiresApproval: true,
          ...(reason ? { reason } : {}),
          warnings,
          note: 'Hand this payload to the business backend. TwinKit never sends it to a PLC.',
        };
      }),
  );

  server.registerTool(
    'twinkit_compute_joint_rotation',
    {
      title: 'Compute a joint rotation',
      description:
        'Pure math helper: turn an axis and an angle in degrees into a unit quaternion [x, y, z, w] and a column-major 4x4 local matrix, optionally composed onto an authored rotation. Useful for checking quaternion signs before writing a definition.',
      inputSchema: {
        axis: vec3Schema.describe('Local rotation axis; it is normalized.'),
        degrees: z.number().describe('Rotation angle in degrees.'),
        baseRotation: quatSchema.optional().describe('Authored rotation to compose onto; defaults to identity.'),
        position: vec3Schema.optional().describe('Local translation in metres; defaults to [0, 0, 0].'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ axis, degrees, baseRotation, position }) =>
      guard(() => {
        const normalized = normalizeAxis(axis);
        const local = axisAngleToQuaternion(normalized, degrees);
        const rotation = baseRotation ? multiplyQuaternion(baseRotation, local) : local;
        return {
          axis: normalized,
          degrees,
          radians: (degrees * Math.PI) / 180,
          quaternion: rotation,
          localMatrix: composeLocalMatrix(position ?? [0, 0, 0], rotation),
        };
      }),
  );

  // Registration is gated, not just execution: a disabled capability must not
  // appear in the tool list, because agents decide from the list.
  if (!options.allowConvert) return;

  server.registerTool(
    'twinkit_convert_step',
    {
      title: 'Convert a CAD file to a web asset',
      description:
        'Run the TwinKit asset pipeline on a STEP/STP (or glTF) file inside the workspace: emits a Draco-compressed model.glb plus a validated asset.manifest.json, then registers the asset. This is the only tool that writes to disk.',
      inputSchema: {
        input: z.string().describe('Workspace-relative path to a .step, .stp, .glb or .gltf file.'),
        outputDir: z
          .string()
          .optional()
          .describe('Workspace-relative output directory; defaults to assets/<source-name>.'),
        assetId: z.string().optional().describe('Library id to write into the manifest.'),
        displayName: z.string().optional().describe('Human readable name shown in Studio.'),
        preset: z.enum(['web', 'high']).default('web').describe('Compression preset.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ input, outputDir, assetId, displayName, preset }) =>
      guard(async () => {
        if (!options.allowConvert) {
          throw new Error(
            'STEP conversion is disabled on this server. Restart it without --no-convert to enable it.',
          );
        }

        const source = await workspace.resolveFile(input, ['.step', '.stp', '.glb', '.gltf']);
        const relativeSource = toPosix(path.relative(workspace.root, source));
        const outDir = outputDir ?? path.join('assets', path.basename(source, path.extname(source)));
        const outAbsolute = await workspace.resolveOutputDirectory(outDir);

        const script = findConverterScript();
        if (!script) {
          throw new Error('Converter not found: scripts/convert.js is missing from this checkout.');
        }

        const args = [script, '-i', source, '-o', outAbsolute, '--preset', preset];
        if (assetId) args.push('--asset-id', assetId);
        if (displayName) args.push('--display-name', displayName);

        const started = Date.now();
        const result = (await execFileAsync(process.execPath, args, {
          cwd: workspace.root,
          timeout: CONVERT_TIMEOUT_MS,
          maxBuffer: 32 * 1024 * 1024,
          windowsHide: true,
        })) as unknown as { stdout: string; stderr: string };

        const manifestPath = path.join(outAbsolute, 'asset.manifest.json');
        if (!existsSync(manifestPath)) {
          throw new Error(`Conversion finished without producing a manifest. Output: ${result.stdout.slice(-500)}`);
        }

        const record = await workspace.registerAssetFile(manifestPath);
        const stderr = result.stderr.trim();

        return {
          source: relativeSource,
          outputDirectory: toPosix(path.relative(workspace.root, outAbsolute)),
          durationMs: Date.now() - started,
          asset: workspace.summarizeAsset(record),
          manifestFile: toPosix(path.relative(workspace.root, manifestPath)),
          ...(stderr ? { warnings: stderr.split('\n').slice(-5) } : {}),
        };
      }),
  );
}
