# @twinkit/protocol

Shared contracts for all TwinKit packages.

- `src/index.ts` — TypeScript types and runtime guards for assembly definitions, telemetry frames and control requests.
- `schemas/assembly-definition.schema.json` — authoritative JSON Schema (draft 2020-12) for Studio output.

This package has no dependency on rendering, storage or transport libraries. Keep it that way: both design time and runtime must be able to use it.

Validating untrusted input is mandatory at the runtime boundary. Use `parseAssemblyDefinition`, `isTelemetryPayload` and `isControlRequestPayload` before any value enters the scene graph or control path.
