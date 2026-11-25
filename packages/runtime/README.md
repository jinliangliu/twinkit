# @twinkit/runtime

Production runtime package. Target responsibilities: load published definitions and assets, bind telemetry to joints, switch between CesiumJS macro view and the WebGPU micro viewport.

**Phase 1 alpha status:** `TwinRuntime` validates the assembly definition and every asset manifest (`parseAssemblyDefinition`, `parseAssetManifest`), resolves `assetId` / `assetNodeId` bindings before any GLB is loaded, constructs a scene graph via `@twinkit/core`, poses joints, and forwards control requests through an injected transport. `TelemetryLink` binds that runtime to a frame source — `WebSocketTelemetrySource` ships with reconnect, ordering and staleness handling. There is no renderer or GIS integration yet.

```ts
const runtime = new TwinRuntime({
  definition,            // untrusted JSON
  assets: [manifest],    // untrusted asset manifests
  onControlRequest: (request) => backend.post('/control', request),
});

runtime.assertAssetsResolved();          // throws on renamed or missing parts
runtime.assetNodeName('valve_handwheel_01'); // glTF node to look up
runtime.bounds;                          // measured bounds for camera framing
runtime.applyTelemetry({ type: 'telemetry', signal: 'PLC.valve_01_status', value: 42, ts: Date.now() });
runtime.poseNode('valve_handwheel_01', 42); // derived from the authored rotation: idempotent
runtime.jointStates();                      // jointValue / rotation / localMatrix per node

// Live data: one link, one source, no send path.
const link = new TelemetryLink(runtime, { staleAfterMs: 2000 });
link.connect(createWebSocketSource({ url: 'ws://127.0.0.1:8787', maxRetries: Infinity }));
link.stats;      // received / applied / rejected / stale / unmatched
link.isStale();  // measured on the consumer's clock

// ...and the pose is ready for the renderer as soon as a frame lands:
const handwheel = runtime.scene.find((node) => node.id === 'valve_handwheel_01');
handwheel?.localMatrix; // column-major, from the last applied frame
```

`applyTelemetry` poses every movable node bound to the signal, so `localMatrix` needs no further work.
Revolute constraints rotate by degrees, prismatic constraints translate by metres; both are derived
from the authored transform, so a replayed frame lands on the same pose instead of adding travel.

`assertAssetsResolved()` exists so a renamed STEP part fails at load with `Unresolved asset bindings: <node> -> <asset>#<node> (missing-asset-node)` instead of rendering an empty scene.

The `onControlRequest` callback is a boundary, not an actuator. Its implementation must send the request to the business backend with authentication and a nonce; direct gateway or PLC access from the browser is forbidden.

Telemetry rules in one line: frames must match the contract, frames older than the last applied
`ts` for their signal are dropped, and freshness is judged locally. The transport has no `send`
method — control intents go through `onControlRequest`.

Note: `pnpm test` builds the packages first, because the runtime test imports the built package (its dependencies resolve through the workspace `exports` map).
