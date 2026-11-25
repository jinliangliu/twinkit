# Valve assembly example

A minimal reference definition for a hand-operated valve: fixed body, revolute stem and handwheel bound to `PLC.valve_01_status`, plus a static pressure sensor.

- `Assembly_Definition.json` — Studio output; validates against [`packages/protocol/schemas/assembly-definition.schema.json`](../../packages/protocol/schemas/assembly-definition.schema.json).
- Every node references `lib_valve_demo_v1` and a concrete `assetNodeId`, matching [`examples/joint-animation/valve.asset.json`](../joint-animation/valve.asset.json). That asset is a generated smoke-test model, not a CAD export.
- Node transforms are the local placement applied on top of the asset; the demo asset is authored with the same offsets, so the rendered result matches the definition exactly.

Example telemetry frame:

```json
{ "type": "telemetry", "signal": "PLC.valve_01_status", "value": 37.5, "ts": 1730000000000 }
```

Example control request (backend validation required before actuation):

```json
{ "type": "control.request", "nodeId": "valve_handwheel_01", "command": "setAngle", "value": 45, "nonce": "5b8c9f21" }
```
