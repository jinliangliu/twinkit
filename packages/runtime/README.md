# @twinkit/runtime

Production runtime package. Target responsibilities: load published definitions, bind telemetry to joints, switch between CesiumJS macro view and the WebGPU micro viewport.

**Phase 0 status:** `TwinRuntime` validates definitions, constructs a scene graph via `@twinkit/core`, applies telemetry to bound joints, and forwards control requests through an injected transport. There is no renderer, WebSocket client or GIS integration yet.

The `onControlRequest` callback is a boundary, not an actuator. Its implementation must send the request to the business backend with authentication and a nonce; direct gateway or PLC access from the browser is forbidden.
