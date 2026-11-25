# @twinkit/runtime

Production runtime package. Target responsibilities: load published definitions and assets, bind telemetry to joints, switch between CesiumJS macro view and the WebGPU micro viewport.

**Phase 1 alpha status:** `TwinRuntime` validates the assembly definition and every asset manifest (`parseAssemblyDefinition`, `parseAssetManifest`), resolves `assetId` / `assetNodeId` bindings before any GLB is loaded, constructs a scene graph via `@twinkit/core`, applies telemetry to bound joints, and forwards control requests through an injected transport. There is no renderer, WebSocket client or GIS integration yet.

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
```

`assertAssetsResolved()` exists so a renamed STEP part fails at load with `Unresolved asset bindings: <node> -> <asset>#<node> (missing-asset-node)` instead of rendering an empty scene.

The `onControlRequest` callback is a boundary, not an actuator. Its implementation must send the request to the business backend with authentication and a nonce; direct gateway or PLC access from the browser is forbidden.

Note: `pnpm test` builds the packages first, because the runtime test imports the built package (its dependencies resolve through the workspace `exports` map).
