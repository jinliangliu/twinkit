# Asset pipeline scripts

## STEP → Draco GLB

```bash
pnpm convert -- -i assets/gate-valve.stp -o assets/gate-valve --preset web
```

Outputs:

- `assets/gate-valve/model.glb` — Draco-compressed glTF binary in metres.
- `assets/gate-valve/nodes.json` — assembly tree with stable IDs, source names, parent IDs and transform matrices.

`nodes.json` is the evidence that the parser captured the structure Studio needs for socket snapping and constraint binding. GLB node names match `nodes[].name` when no mapping file is used.

### Why step2glb

The unscoped `assembly2glb` package does not exist on npm. The scoped [`@chanleeeee/assembly2glb`](https://www.npmjs.com/package/@chanleeeee/assembly2glb) exists but requires a local Conda environment with `pythonocc-core` (~3 GB). `step2glb` runs on Node 22, is deterministic, emits stable occurrence IDs, requests metres from the STEP reader, and applies Draco compression via `web`/`high` presets. Use it as the default pipeline; swap in the scoped package only when a Conda-based environment is available.

### Mapping and compression measurement

```bash
pnpm convert -- -i valve.stp -o out --mapping mapping.json \
  --baseline exports/valve-uncompressed.glb
```

- `--mapping` renames occurrences and assigns semantic roles before export. Update `Assembly_Definition.json` to reference the mapped names.
- `--baseline` is an optional uncompressed GLB. `nodes.json` then reports `compression.reductionPercent`. Do **not** claim a 70% reduction without a real baseline from the same source model; the converter reports bytes, not marketing numbers.

### Limits

step2glb caps assemblies at 512 occurrences, 32 levels, 2M triangles/vertices and 16 MiB output. Larger plants must be split into per-equipment assets before conversion.
