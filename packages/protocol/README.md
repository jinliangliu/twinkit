# @twinkit/protocol

Shared contracts for all TwinKit packages.

- `src/index.ts` — TypeScript types and runtime guards for assembly definitions, asset manifests, telemetry frames and control requests.
- `src/flow.ts` — read-only flow-replay overlay: `FlowNetwork` topology, `flow-series.bin` parsing and load-time validation. Use `parseFlowNetworkForDocument` for production loading, so version binding and node resolution cannot be forgotten.
- `src/flow-replay.ts`, `src/flow-arrows.ts`, `src/flow-particles.ts` — DOM-free replay maths: time lookup/linear sampling/device readings, L1 arrow layout (with pipe-containment clamp), L2 particle phase (pure function of time).
- `schemas/assembly-definition.schema.json` — authoritative JSON Schema (draft 2020-12) for Studio output.
- `schemas/asset-manifest.schema.json` — authoritative JSON Schema for the sidecar emitted next to every GLB by the asset pipeline.
- `schemas/flow-network.schema.json` — closed JSON Schema for the flow overlay; field sets are pinned against `src/flow.ts` by `test/flow.test.mjs`.

This package has no dependency on rendering, storage or transport libraries. Keep it that way: both design time and runtime must be able to use it.

Validating untrusted input is mandatory at the runtime boundary. Use `parseAssemblyDefinition`, `parseAssetManifest`, `isTelemetryPayload` and `isControlRequestPayload` before any value enters the scene graph or control path. Flow overlays use `parseFlowNetworkForDocument(value, { version, nodeIds })` — the plain `parseFlowNetwork` checks structure only and is for DOM-free unit tests, not loading.

A flow overlay is an independent sidecar keyed by `assemblyId`; it never enters `Assembly_Definition.json`. It replays a simulation's result as a visual proxy — never a CFD solver, never a control path. See `docs/guide/flow-replay-plan.md` for the contract, the implemented stages and the acceptance criteria that still need a real simulation export.

The guards are deliberately stricter than the schema in two places, because both would hang or crash a naive renderer:

- `parentId` must reference an existing node and cycles are rejected (including a node that is its own parent);
- asset manifests must be in metres, carry at least one node, and use 16-number transforms.

`parseAssetManifest` is also the guard for `AssemblyNode.assetNodeId`: the runtime resolves that value against `nodes[].id` first, then `nodes[].name`, so a renamed STEP occurrence still binds through its stable hash id.
