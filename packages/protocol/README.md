# @twinkit/protocol

Shared contracts for all TwinKit packages.

- `src/index.ts` — TypeScript types and runtime guards for assembly definitions, asset manifests, telemetry frames and control requests.
- `schemas/assembly-definition.schema.json` — authoritative JSON Schema (draft 2020-12) for Studio output.
- `schemas/asset-manifest.schema.json` — authoritative JSON Schema for the sidecar emitted next to every GLB by the asset pipeline.

This package has no dependency on rendering, storage or transport libraries. Keep it that way: both design time and runtime must be able to use it.

Validating untrusted input is mandatory at the runtime boundary. Use `parseAssemblyDefinition`, `parseAssetManifest`, `isTelemetryPayload` and `isControlRequestPayload` before any value enters the scene graph or control path.

The guards are deliberately stricter than the schema in two places, because both would hang or crash a naive renderer:

- `parentId` must reference an existing node and cycles are rejected (including a node that is its own parent);
- asset manifests must be in metres, carry at least one node, and use 16-number transforms.

`parseAssetManifest` is also the guard for `AssemblyNode.assetNodeId`: the runtime resolves that value against `nodes[].id` first, then `nodes[].name`, so a renamed STEP occurrence still binds through its stable hash id.
