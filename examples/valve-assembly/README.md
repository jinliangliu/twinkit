# Valve assembly example

A minimal reference definition for a hand-operated valve: fixed body, revolute stem and handwheel bound to `PLC.valve_01_status`, plus a static pressure sensor.

- `Assembly_Definition.json` — Studio output; validates against [`packages/protocol/schemas/assembly-definition.schema.json`](../../packages/protocol/schemas/assembly-definition.schema.json).
- Asset IDs are placeholders for Phase 1. No binary assets are shipped in this repository.

Example telemetry frame:

```json
{ "type": "telemetry", "signal": "PLC.valve_01_status", "value": 37.5, "ts": 1730000000000 }
```

Example control request (backend validation required before actuation):

```json
{ "type": "control.request", "nodeId": "valve_handwheel_01", "command": "setAngle", "value": 45, "nonce": "5b8c9f21" }
```
