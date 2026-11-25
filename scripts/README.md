# Asset pipeline scripts

## STEP → Draco GLB + manifest

```bash
pnpm convert -- -i assets/gate-valve.stp -o assets/gate-valve \
  --asset-id lib_gate_valve_v1 --display-name "Gate valve" --preset web
```

Outputs:

- `assets/gate-valve/model.glb` — Draco-compressed glTF binary, metres.
- `assets/gate-valve/asset.manifest.json` — the sidecar defined by `packages/protocol/schemas/asset-manifest.schema.json`: source hashes, `units`, `triangleCount`, the STEP tree with stable occurrence IDs and source names, measured `bounds`, and compression bytes.

The manifest is the only thing Studio and Runtime read when binding. GLB node names match `nodes[].name` unless a mapping file is used; stable `nodes[].id` values survive a rename in CAD, which is why the assembly definition can bind by either.

### Why step2glb

The unscoped `assembly2glb` package does not exist on npm. The scoped [`@chanleeeee/assembly2glb`](https://www.npmjs.com/package/@chanleeeee/assembly2glb) exists but requires a local Conda environment with `pythonocc-core` (~3 GB). `step2glb` runs on Node 22, is deterministic, emits stable occurrence IDs, requests metres from the STEP reader, and applies Draco compression via `web`/`high` presets. Use it as the default pipeline; swap in the scoped package only when a Conda-based environment is available.

### Mapping and compression measurement

```bash
pnpm convert -- -i valve.stp -o out --mapping mapping.json \
  --baseline exports/valve-uncompressed.glb
```

- `--mapping` renames occurrences and assigns semantic roles before export. Update `Assembly_Definition.json` to reference the mapped names.
- `--baseline` is an optional uncompressed GLB. The manifest then reports `compression.baselineBytes` and `compression.reductionPercent`. Do **not** claim a 70% reduction without a real baseline from the same source model.

### Structure-only assemblies

A STEP file that only references external part files (occurrences, no `ADVANCED_FACE`) converts successfully to an empty GLB — 0 triangles, one root node. That is correct, not a bug: there is no geometry in the file. Export a populated assembly or convert parts individually.

### Limits

step2glb caps assemblies at 512 occurrences, 32 levels, 2M triangles/vertices and 16 MiB output. Larger plants must be split into per-equipment assets before conversion.

## Mock telemetry gateway

```bash
pnpm gateway                                              # ws://127.0.0.1:8787, 10 Hz, sweep 0..90
node scripts/mock-gateway.js --port 0 --hz 25 --scenario step --period 4000
```

Publishes `TelemetryPayload` frames on `PLC.valve_01_status` over a zero-dependency RFC 6455 server
(`scripts/lib/ws-server.js`). `GET /health` reports connection and frame counts. Scenarios: `sweep`
(cosine between min and max), `step` (half-period alternation), `idle` (held at min).

The gateway is a **sensor simulator**: it emits telemetry and accepts no commands, so running it does
not create a control path to anything. Use `--port 0` in tests to get a free port.

## Studio asset library

```bash
node scripts/build-studio-library.js                                  # bundled reference asset
node scripts/build-studio-library.js path/to/asset.manifest.json ...  # extra assets
```

Copies each manifest's GLB into `apps/studio/public/library/glb/`, rewrites `glb.uri` to the copy,
writes `catalog.json` and drops the reference `Assembly_Definition.json` next to it. Studio's `dev`
and `build` scripts run this first; `public/library/` is git-ignored so the library is never a second
source of truth.

## Demo assets

```bash
pnpm demo:glb     # regenerate examples/joint-animation/valve.glb
pnpm demo:asset   # regenerate examples/joint-animation/valve.asset.json
```

The demo asset uses the same manifest contract as a converted STEP asset, so the browser example exercises the real binding path.
