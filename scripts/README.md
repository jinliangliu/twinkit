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
- `--anchors` supplies mating points. Without it, every part gets seven anchors derived from its own bounds (six faces plus the centre), marked `derived: true`. The file is an array of `{ id, nodeId, kind: "mount"|"center", position, axis, name? }` in the part's local frame; entries replace derived anchors with the same id.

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

## Adding a part to the Studio library

```bash
pnpm asset assets/gate-valve.stp --display-name "Gate valve"
pnpm asset part.glb --asset-id lib_gate_valve_v1 --preset high --mapping names.json
```

This is the everyday command and the one to reach for first:

1. runs the conversion above into `assets/<name>/` (lowercased, hyphenated),
2. prints the occurrence ids to bind as `assetNodeId` in `Assembly_Definition.json`,
3. rebuilds `apps/studio/public/library/`, so the part is in Studio on the next refresh.

Re-running it on the same source bumps the patch version (content changed, so the version must too)
and keeps the folder's `assetId` (assemblies already point at it). An `assetId` that belongs to a
different folder is rejected *before* conversion. `--no-build` converts without touching the library;
`--out` overrides the folder.

`assets/` is git-ignored: sources are large and often licensed, and conversion is reproducible.

### Preflight one large assembly

`pnpm cad` is the same conversion with the STEP tree read first, for files where a blind build costs
minutes:

```bash
pnpm cad assets/skid/assembly.STEP --out assets/skid --asset-id lib_skid_v1 --dry-run
pnpm cad assets/skid/assembly.STEP --out assets/skid --asset-id lib_skid_v1
```

The report lists occurrences / assemblies / parts / depth / triangles and the warnings that matter
(`unnamed` parts, duplicate names, >1M triangles); a structure-only STEP is refused before the output
folder exists. After the build the manifest is checked against the GLB on disk — units, bytes,
sha256, node count, measured triangles, bounds — and the bindable occurrence ids are printed.
`--no-build` skips the library rebuild; everything else matches `pnpm asset`.

### Backfill pivots on assets converted before the field existed

Each part's geometry centre is written into the manifest as `nodes[].pivot`, the default rotation
centre for a joint. Assets converted earlier lack it, and their STEP is usually gone:

```bash
pnpm pivots                    # every folder in assets/, from the GLB on disk
pnpm pivots assets/gantry-s1   # one asset
pnpm pivots --check            # report drift only; exits 1 if anything would be rewritten
```

It is idempotent — a manifest whose pivots already match its GLB is left byte-identical — so it is
safe to run before a library rebuild.

## Studio asset library

```bash
node scripts/build-studio-library.js                                  # everything in the repo
node scripts/build-studio-library.js path/to/asset.manifest.json ...  # plus explicit manifests
node scripts/build-studio-library.js --out .workbuddy/viewer-qa/cascade-studio-public  # frozen copy
```

`--out` is how a frozen catalog is made — a QA run that must not change when `assets/` does.
`scripts/dev-stack.mjs` serves the repo library (same as `pnpm studio`); point
`STUDIO_PUBLIC_DIR` at that copy to run Studio against a frozen set instead. It used to serve the
copy by default, which is why a freshly converted part could be missing from Studio's ASSET LIBRARY
while sitting in `assets/`.

Sources are the shipped `examples/joint-animation/valve.asset.json` plus every
`assets/<name>/asset.manifest.json`, discovered by convention rather than a registry list — a list
drifts, a directory does not. The script copies each GLB into `apps/studio/public/library/glb/`,
rewrites `glb.uri` to the copy, writes `catalog.json` and drops the reference
`Assembly_Definition.json` next to it. The copy directory is wiped first, so a deleted conversion
cannot leave stale bytes behind. Studio's `dev` and `build` scripts run this first;
`public/library/` is git-ignored so the library is never a second source of truth.

## Demo assets

```bash
pnpm demo:glb     # regenerate examples/joint-animation/valve.glb
pnpm demo:asset   # regenerate examples/joint-animation/valve.asset.json
```

The demo asset uses the same manifest contract as a converted STEP asset, so the browser example exercises the real binding path.
