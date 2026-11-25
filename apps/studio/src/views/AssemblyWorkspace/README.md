# AssemblyWorkspace view

Planned Studio view for semantic assembly authoring.

Responsibilities:
- 3D viewport with drag and socket snapping;
- scene tree with parent/child relationships derived from asset `nodes.json`;
- constraint inspector for `fixed`, `revolute` and `prismatic` joints with limits;
- binding panel mapping joint values to telemetry signal paths;
- publish preview that emits an `Assembly_Definition.json` validated by `@twinkit/protocol`.

The workspace never executes control commands. Publishing writes a new definition version; it never writes to equipment.
