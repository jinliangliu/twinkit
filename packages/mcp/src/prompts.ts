/**
 * MCP prompts.
 *
 * Prompts are where the domain rules live. They inject the *real* inventory of
 * the workspace, so the model never has to invent an assetId or a part name.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { TwinWorkspace } from './workspace.js';

function inventory(workspace: TwinWorkspace, limit = 12): string {
  const lines: string[] = [`Workspace root: ${workspace.root}`];

  const assemblies = workspace.listAssemblies();
  if (assemblies.length === 0) {
    lines.push('Assemblies: none indexed.');
  } else {
    lines.push('Assemblies:');
    for (const record of assemblies.slice(0, limit)) {
      lines.push(
        `  - ${record.definition.assemblyId} v${record.definition.version} — ${record.definition.nodes.length} nodes — ${record.file}`,
      );
    }
  }

  const assets = workspace.listAssets();
  if (assets.length === 0) {
    lines.push('Assets: none indexed. Run twinkit_convert_step before authoring a definition.');
  } else {
    lines.push('Assets (use these exact ids, never invented ones):');
    for (const record of assets.slice(0, limit)) {
      const { manifest } = record;
      const parts = manifest.nodes
        .filter((node) => node.name !== undefined)
        .slice(0, 10)
        .map((node) => `${node.name}${node.kind === 'assembly' ? ' (assembly)' : ''}`);
      lines.push(
        `  - ${manifest.assetId} v${manifest.version} — ${manifest.triangleCount} triangles, ` +
          `${manifest.nodes.length} nodes${manifest.bounds ? `, bounds ${JSON.stringify(manifest.bounds)}` : ''}`,
      );
      if (parts.length > 0) lines.push(`      nodes: ${parts.join(', ')}`);
    }
  }

  return lines.join('\n');
}

export function registerPrompts(server: McpServer, workspace: TwinWorkspace): void {
  server.registerPrompt(
    'twinkit_author_assembly',
    {
      title: 'Author an assembly binding',
      description:
        'Draft or extend an Assembly_Definition that binds real asset parts to a hierarchy, validates against the contract, and opens cleanly in the runtime.',
      argsSchema: {
        goal: z.string().describe('What the assembly should represent, in plain language.'),
        assemblyId: z.string().optional().describe('Existing assembly to extend, if any.'),
      },
    },
    async ({ goal, assemblyId }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Author a TwinKit assembly definition for: ${goal}`,
              assemblyId ? `Extend assembly: ${assemblyId}` : 'Create a new assembly id (snake_case, e.g. tyz_station_001).',
              '',
              'Live inventory:',
              inventory(workspace),
              '',
              'Contract rules:',
              '- Read the twinkit://schema/assembly-definition resource before writing fields.',
              '- Every node needs id, assetId and transform.position (metres) + transform.rotation ([x, y, z, w], identity is [0, 0, 0, 1]).',
              '- Use assetNodeId to select a specific part inside an asset; copy the exact node name or id from the inventory above.',
              '- Use parentId for hierarchy. Parents must exist and must not form a cycle.',
              '- Revolute joints: constraints[].axis is a local unit vector, limits are [minDegrees, maxDegrees], dataBinding is a signal path such as "PLC.valve_01_status".',
              '- Never invent an assetId or an assetNodeId. If the part is missing, say so and propose converting it.',
              '',
              'Workflow:',
              '1. Optionally call twinkit_inspect_asset to see the full node tree and bounds.',
              '2. Call twinkit_validate_definition and fix every reported issue path.',
              '3. Call twinkit_open_assembly and confirm ready=true and unresolved=[].',
              '4. Call twinkit_read_joints to sanity-check the initial pose.',
              '',
              'Do not propose sending commands to equipment. This server only drafts control payloads for human approval.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'twinkit_diagnose_assembly',
    {
      title: 'Diagnose an assembly',
      description:
        'Explain exactly why an assembly does not render or does not react to telemetry, and propose the smallest fix.',
      argsSchema: {
        assemblyId: z.string().optional().describe('Assembly to diagnose; defaults to the active one.'),
      },
    },
    async ({ assemblyId }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Diagnose the TwinKit assembly ${assemblyId ?? '(active assembly)'}.`,
              '',
              'Live inventory:',
              inventory(workspace),
              '',
              'Method:',
              '1. twinkit_open_assembly — read stats, bindings, unresolved and warnings.',
              '2. For each unresolved entry: "missing-asset" means the assetId is not in the library; "missing-asset-node" means the asset exists but assetNodeId matches no node id or name.',
              '3. twinkit_inspect_asset on the referenced asset and compare exact node names/ids.',
              '4. twinkit_read_joints — nodes with joint=null ignore telemetry because they have no revolute/prismatic constraint.',
              '5. twinkit_validate_definition on the corrected document.',
              '',
              'Report: symptom, root cause with the failing path, minimal fix, and how to verify it (which tool and which field to check).',
            ].join('\n'),
          },
        },
      ],
    }),
  );
}
