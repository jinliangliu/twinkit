/**
 * MCP resources: read-only views of the workspace, the contract schemas and the
 * safety model. Resources are the cheap way for an agent to pull context
 * without spending a tool call.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { SAFETY_POSTURE } from './safety.js';
import type { TwinWorkspace } from './workspace.js';

const require = createRequire(import.meta.url);

const SUMMARY_URI = 'twinkit://workspace/summary';
const SAFETY_URI = 'twinkit://safety';
const ASSEMBLY_SCHEMA_URI = 'twinkit://schema/assembly-definition';
const ASSET_SCHEMA_URI = 'twinkit://schema/asset-manifest';

function readSchema(name: string): string {
  try {
    return readFileSync(require.resolve(`@twinkit/protocol/schemas/${name}`), 'utf8');
  } catch (error) {
    return JSON.stringify(
      {
        error: `Schema ${name} could not be resolved from the MCP package.`,
        detail: error instanceof Error ? error.message : String(error),
      },
      null,
      2,
    );
  }
}

const jsonContent = (uri: string, payload: unknown) => ({
  contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) }],
});

export function registerResources(server: McpServer, workspace: TwinWorkspace): void {
  server.registerResource(
    'workspace-summary',
    SUMMARY_URI,
    {
      title: 'TwinKit workspace summary',
      description: 'Indexed assemblies, assets, load errors and the active session.',
      mimeType: 'application/json',
    },
    async () => jsonContent(SUMMARY_URI, workspace.summary()),
  );

  server.registerResource(
    'safety',
    SAFETY_URI,
    {
      title: 'TwinKit MCP safety model',
      description: 'What this server can and cannot do, in machine-readable form.',
      mimeType: 'application/json',
    },
    async () => jsonContent(SAFETY_URI, SAFETY_POSTURE),
  );

  server.registerResource(
    'assembly-definition-schema',
    ASSEMBLY_SCHEMA_URI,
    {
      title: 'Assembly definition JSON Schema',
      description: 'The authoritative contract between Studio and Runtime.',
      mimeType: 'application/json',
    },
    async () => ({
      contents: [
        {
          uri: ASSEMBLY_SCHEMA_URI,
          mimeType: 'application/json',
          text: readSchema('assembly-definition.schema.json'),
        },
      ],
    }),
  );

  server.registerResource(
    'asset-manifest-schema',
    ASSET_SCHEMA_URI,
    {
      title: 'Asset manifest JSON Schema',
      description: 'The contract emitted by the STEP conversion pipeline.',
      mimeType: 'application/json',
    },
    async () => ({
      contents: [
        {
          uri: ASSET_SCHEMA_URI,
          mimeType: 'application/json',
          text: readSchema('asset-manifest.schema.json'),
        },
      ],
    }),
  );

  server.registerResource(
    'assembly',
    new ResourceTemplate('twinkit://assemblies/{assemblyId}', {
      list: async () => ({
        resources: workspace.listAssemblies().map((record) => ({
          uri: `twinkit://assemblies/${encodeURIComponent(record.definition.assemblyId)}`,
          name: record.definition.assemblyId,
          title: `${record.definition.assemblyId} v${record.definition.version}`,
          mimeType: 'application/json',
          description: `${record.definition.nodes.length} nodes · ${record.file}`,
        })),
      }),
      complete: {
        assemblyId: (value) =>
          workspace
            .listAssemblies()
            .map((record) => record.definition.assemblyId)
            .filter((id) => id.startsWith(value)),
      },
    }),
    {
      title: 'Assembly definition',
      description: 'The raw Assembly_Definition.json for an indexed assembly.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const assemblyId = String(variables['assemblyId'] ?? '');
      const record = workspace.getAssembly(assemblyId);
      return jsonContent(uri.href, { file: record.file, definition: record.definition });
    },
  );

  server.registerResource(
    'asset',
    new ResourceTemplate('twinkit://assets/{assetId}', {
      list: async () => ({
        resources: workspace.listAssets().map((record) => ({
          uri: `twinkit://assets/${encodeURIComponent(record.manifest.assetId)}`,
          name: record.manifest.assetId,
          title: record.manifest.displayName ?? record.manifest.assetId,
          mimeType: 'application/json',
          description: `${record.manifest.triangleCount} triangles · ${record.file}`,
        })),
      }),
      complete: {
        assetId: (value) =>
          workspace
            .listAssets()
            .map((record) => record.manifest.assetId)
            .filter((id) => id.startsWith(value)),
      },
    }),
    {
      title: 'Asset manifest',
      description: 'The asset.manifest.json sidecar, including the STEP node tree.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const assetId = String(variables['assetId'] ?? '');
      const record = workspace.getAsset(assetId);
      return jsonContent(uri.href, { file: record.file, manifest: record.manifest });
    },
  );
}
