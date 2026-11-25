# TwinKit Studio

Planned web application for design-time assembly authoring.

## Scope

1. **Asset library** — browse approved glTF assets and their extracted sockets.
2. **3D assembly viewport** — drag parts, snap at sockets, inspect the scene tree.
3. **Constraint inspector** — configure fixed, revolute and prismatic joints with limits.
4. **Binding panel** — map joint values to telemetry signal paths.
5. **Publish preview** — review the generated `Assembly_Definition.json` and its version before release.

Studio must never connect to a PLC, telemetry stream or live equipment. It writes definitions only.

**Phase 0 status:** this directory holds the specification only. No application code exists yet.
