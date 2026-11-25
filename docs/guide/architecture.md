# Architecture

TwinKit has four processes: asset pipeline, Studio, publishing, and runtime. The only artifact crossing the design/runtime boundary is `Assembly_Definition.json`.

- `@twinkit/protocol` defines that artifact and the WebSocket payloads. It has no rendering or storage dependencies.
- `@twinkit/core` owns the scene graph, constraint handling and WebGPU rendering primitives.
- `@twinkit/runtime` loads definitions, applies telemetry (a `TelemetryLink` over WebSocket with ordering, reconnect and staleness handling) and coordinates CesiumJS macro views with the micro viewport.
- `@twinkit/authoring` is the design-time model behind Studio: draft nodes, catalog, world-preserving reparenting and publish preflight. DOM-free, so the rules are testable without a browser.
- `apps/studio` authors definitions on top of `@twinkit/authoring`. It must never connect to live equipment.

Control flow is one-way at the safety boundary: the runtime emits a `control.request` with a nonce, the business backend authorizes it, and an industrial gateway actuates. The browser never addresses a PLC directly.

For the full design — including ENU macro/micro handoff, the three constraint types, asset compression and versioning — see [`ARCHITECTURE.md`](https://github.com/jinliangliu/twinkit/blob/main/ARCHITECTURE.md).
