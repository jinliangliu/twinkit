# Asset pipeline

The pipeline turns a CAD source into two files that the runtime can trust: a Draco-compressed GLB and an `asset.manifest.json` sidecar. No CAD parser is written in this repository — `step2glb` (OpenCascade compiled to WebAssembly) does the parsing, and TwinKit only normalizes the result.

## Command

```bash
pnpm convert -- \
  -i path/to/part.stp \
  -o assets/part \
  --asset-id lib_part_v1 \
  --asset-version 1.0.0 \
  --display-name "Gate valve"
```

| Flag | Meaning |
| --- | --- |
| `-i, --input` | STEP (`.step` / `.stp`) or glTF (`.glb` / `.gltf`) source |
| `-o, --out` | Output directory |
| `--asset-id` | Library id referenced by `Assembly_Definition.assetId`; defaults to `lib_<slug>_v1` |
| `--asset-version` | Semver of the asset, bumped whenever the source changes |
| `--display-name` | Name shown in the asset library |
| `--preset` | `web` (default) or `high` Draco quantization |
| `--baseline` | Optional uncompressed GLB used to report size reduction |

Output:

```text
assets/part/
├── model.glb              # glTF 2.0 binary, Draco-compressed
└── asset.manifest.json    # asset-manifest.schema.json
```

## Upload from Studio

The **CAD Import** tab in Studio uploads sources to a small Node service
(`pnpm convert:http`, default `127.0.0.1:8793`). The browser never parses CAD:
it streams raw bytes with a file-name header, so no multipart dependency is
needed, and the service validates both the name and the content before a job
is created.

Accepted sources are `.step`, `.stp` (ISO 10303-21 Part 21 text) and `.glb`
(glTF 2.0 binary). `.gltf` is deliberately refused: it is not a standalone
source. The per-file ceiling is 64 MB (`CONVERT_MAX_BYTES`), and `step2glb@
0.2.0` has a hard 512-occurrence limit — files above it fail with an explicit
message rather than a silent empty GLB.

That message says what the limit is and what can be done about it: the assembly
has more occurrences than the converter accepts, so either split it into
sub-assemblies or raise `LIMITS.maxOccurrences` in the converter itself. The
ceiling is step2glb's, not TwinKit's — `0.2.0` is the latest release and its CLI
exposes no flag for it — so `convert.js` reports the breach instead of hiding
it. The same applies to its 2,000,000 triangle / vertex ceilings and 32-level
nesting depth.

Re-importing a file that is already in the library updates it in place: the
output directory is derived from the file name (`libraryFolderName`, which
normalises to `prms-g160`), so the existing manifest is found and its version
bumped to the next patch. The asset id is derived separately (`defaultAssetId`,
which normalises to `lib_prms_g160_v1`) and is kept across re-imports. Those two
normalisations differ — hyphens for the folder, underscores for the id — and a
folder named by the other rule looks like a second asset, which fails as an
`assetId already belongs to …` conflict rather than as a duplicate.

Each job shows three real phases: **Inspect** (step2glb reads the assembly
tree), **Build** (tessellation + Draco), **Verify** (manifest, GLB bytes,
sha256, units, then library rebuild). Uploads are queued one at a time because
step2glb is CPU-bound; queued and running jobs can be cancelled, failed jobs
retried, and finished jobs removed. When a job succeeds Studio reloads the
catalog in place.

The uploaded STEP remains the design truth. The Draco GLB is a lossy visual
proxy: it is not a source for machining, tolerances or PMI.

## Preflight a large assembly

`pnpm asset` converts immediately, which is right for a part and wrong for a 90-part skid whose cost
you cannot see until the build is over. `pnpm cad` runs the same conversion behind two extra steps:

```bash
pnpm cad assets/skid/assembly.STEP --out assets/skid --asset-id lib_skid_v1 --dry-run   # report only
pnpm cad assets/skid/assembly.STEP --out assets/skid --asset-id lib_skid_v1             # convert
```

- **Preflight** reads the STEP tree first: occurrences, assemblies, parts, depth, triangles, and how
  many names repeat. A structure-only file (occurrences, no faces) is refused *before* the output
  folder is created, instead of leaving an empty folder plus a valid GLB that draws nothing.
- **Verify** reads the finished manifest back and checks it against the bytes on disk — `units`,
  size, `glb.sha256`, node count, measured triangles, bounds. A manifest that disagrees with its GLB
  is how a stale asset keeps rendering; the build itself never notices.

Measured on a real pressure-regulation skid (9.3 MB STEP, 95 occurrences, 84 parts, 3 levels):

| Metric | Value |
| --- | --- |
| Triangles at `inspect` quality | 198,464 |
| Build time, `--preset web` | 23 s |
| Draco GLB | 464 kB |
| Triangles in the GLB | 100,382 |

The two triangle numbers differ because the `web` preset tessellates coarser than `inspect`; the
manifest records the GLB one. In this file the CAD names are Turkish and partly garbled
(`DN80 VANA FLANܭ2`), and 31 of 84 parts are `unnamed`. Treat a label as decoration and bind by
occurrence id.

### How Studio names an imported part

The draft node id is what motion tracks, anchors and the twin bind to, so it has to be both readable
and stable. Three rules, all decided from the asset document rather than from import order:

| CAD label | Draft id | Why |
| --- | --- | --- |
| unique name (`DN80 TE 1`) | `dn80_te_1` | read it, bind it |
| repeated name (`DN50 FLAN` ×7) | `dn50_flan_44ded109` | the occurrence code is the only thing that differs |
| `unnamed` | `unnamed_62503693` | same |
| `unnamed` **root** | `pressure_regulation_skid` | the first row of a 95-node tree should say what the asset is |

The suffix is the first eight hex characters of the occurrence id, and it replaces the old `-2`,
`-3` counters. That is a correctness fix, not cosmetics: a counter depends on import order, so
deleting one part and adding it back renumbered its siblings, and a motion track could end up driving
a different valve. Every id is unique inside the draft and identical across re-imports.

The full id is never hidden — it is the row's tooltip, the inspector's `occ_…` line (click to copy),
and searchable in both the parts table and the scene tree.

## Sockets and mating faces

A socket is an anchor with a bore radius and a role. It is authored by the CAD
exporter or a survey sidecar; it is **not** inferred from the GLB triangles.
`step2glb` returns a mesh, not B-Rep topology, so automatic face extraction needs
a CAD kernel and is deliberately not guessed here.

Pass sockets in the same `--anchors` file used for authored anchors:

```json
[
  {
    "id": "flange_01/port",
    "nodeId": "flange_01",
    "name": "DN80 outlet",
    "kind": "mount",
    "position": [0.0, 0.12, 0.0],
    "axis": [0.0, 1.0, 0.0],
    "socket": { "role": "port", "radius": 0.04, "depth": 0.02 }
  }
]
```

`axis` is the outward face normal. In Studio, `Snap` between a plug and a port
aligns the plug axis to the opposite port axis, then places the centres
together; bare anchors remain translation-only. The radius is displayed for the
operator but not treated as a clearance check.

## What the manifest guarantees

- **Metres.** The STEP reader is asked for metres; a manifest reporting anything other than `m` is rejected.
- **Stable ids.** Every STEP occurrence gets a hash-based id, so renaming a part in CAD does not break scene-graph references. The authored name stays available for humans.
- **Measured bounds.** Bounds are computed from the produced GLB's `POSITION` accessors and node transforms — never from the source file — and are used for camera framing.
- **Hashes.** `source.sha256` and `glb.sha256` make a stale asset detectable.
- **Triangle budget, measured.** `triangleCount` is counted from the produced GLB's index accessors, not from the STEP header and not from the `inspect` pass — `build` tessellates at the preset's deflection while `inspect` uses the reader's default, so only the GLB number describes the mesh that will actually be drawn.
- **Anchors, with provenance.** Each part gets seven anchors — six face centres and the centre — derived from that part's own local bounds and marked `derived: true`. Snapping uses them; Studio shows the marker, because a derived face is a guess. Pass `--anchors anchors.json` to supply real mating faces instead; authored anchors replace derived ones with the same id.
- **A pivot per part.** `nodes[].pivot` is the centre of that part's own geometry, in the same frame as its vertices. A baked STEP export writes identity transforms for every occurrence and leaves the triangles in machine coordinates, so a node's origin is the machine base — a 90° joint on a valve would swing it three metres across the skid. The pipeline records the centre as the default rotation centre; Studio can override it per joint, because a shaft line is a design decision, not a bounding-box fact.

Assets converted before `pivot` existed carry manifests without it. `pnpm pivots` recomputes it from the GLB already on disk (idempotent; `--check` reports drift without writing), which is the only option once the source STEP is gone. Re-running `pnpm cad` writes it too.

The runtime validates the manifest with `parseAssetManifest()` before touching any node name, and `resolveAssets()` reports `missing-asset` / `missing-asset-node` bindings instead of rendering an empty scene.

## Measured result

A real CATIA V5 AP214 part (`sg1-c5-214.stp`, from the public CAx-IF sample set used by `occt-import-js`):

| Metric | Value |
| --- | --- |
| STEP source | 23,354 B |
| Draco GLB | 4,128 B |
| Size reduction | 82.3% |
| Triangles | 1,952 |
| Nodes | 2 (`assembly` root → `part` "SG1") |
| Bounds | `[-0.0399, -0.0399, -0.07] … [0.0399, 0.0399, 0.084]` m |

For a second part (`TAIL_TURBINE.stp`, 39,730 B) the GLB is 2,840 B with 328 triangles.

## Known caveats

1. **Structure-only STEP assemblies.** An assembly file that references external part files (for example `s1-c5-214.stp`, which contains five `NEXT_ASSEMBLY_USAGE_OCCURRENCE` entries and zero faces) converts to a valid but empty GLB. This is correct behaviour: there is no geometry to convert. Export a fully populated assembly, or convert each part and assemble in Studio.
2. **Names come from the CAD tree.** A part may be named `unnamed` when the STEP has no product name. Studio keeps the name for humans and appends the occurrence code when the name cannot identify the part alone; bind by the occurrence id, never by the label.
3. **Compression numbers are end-to-end.** The reduction above compares the STEP file with the Draco GLB; it includes tessellation and quantisation, not Draco alone.

## The decoder is part of the deployment

Every GLB this pipeline writes is Draco-compressed. `@loaders.gl/gltf` would
decode it by fetching a decoder from `gstatic` and a worker from `unpkg` — fine
on the open internet, and silently fatal on a plant network, where every part
renders as nothing.

So the decoder ships with the app: `scripts/copy-draco-decoder.js` copies
`draco_wasm_wrapper.js` and `draco_decoder.wasm` out of `@loaders.gl/draco` into
each app's `public/draco/`, and `configureDraco()` hands them to the loader
through `modules.draco3d`, which never touches the network. Studio and the viewer
both call it before the first asset loads, and the browser test asserts that a
Draco asset renders with **zero** third-party requests.

## Splitting a fused part for articulation

A STEP part is one rigid body. The skid's DN50 butterfly valve
(`V-DN50 - 2''''`, mesh 14) is modelled as a single fused mesh — body, end
flanges, tie rods, stem and lever share one connected triangle set — so any
revolute joint on that node spins the whole valve about its bounding-box centre
instead of turning the lever about the stem. Where the CAD has the lever as a
separate occurrence (the skid's two DN80 valves do) no split is needed; when it
does not, derive an articulated asset rather than binding a joint to the fused
part:

```bash
pnpm derive:valve            # writes assets/dn50-butterfly-valve/
pnpm derive:valve -- --check # fail when the derived output drifts
```

`scripts/derive-dn50-valve.mjs` decodes the source primitive, gives each
triangle to either the fixed body or the rotating lever assembly by measured
geometry (the 15 mm lever strip beyond the stem plate, the stem nut/stud on the
stem axis), and re-encodes both sides as a two-node Draco GLB under the same
material. Nothing is re-meshed: triangle counts are asserted against the source
(3184 = 2922 body + 262 lever) and the source GLB's manifest hash is checked
first, so a reshaped source fails loudly instead of splitting wrongly. The
output is local data like every other folder under `assets/`.

The lever turns about the vertical stem axis measured on the valve
(x = 0.3562 m, z = 2.8127 m, the pipe centre line). `examples/dn50-valve-lever/Assembly_Definition.json`
is the tracked reference binding and the document Studio stages for **Load example** and the first
run: the body stays `fixed`, the lever carries the revolute constraint (`axis [0,1,0]`,
`limits [0,90]`, `pivot [0.3562, 0.83, 2.8127]`), the telemetry binding
`PLC.dn50_lever_angle` and a 4 s ping-pong clip. Without the binding the preflight reports an
`unbound-joint` warning, which Mario repeats when it checks the assembly. The manifest's `pivot` for
the lever node stays its geometry centre — the joint pivot belongs to the constraint, as with every
other part.

## Demo asset

`examples/joint-animation/valve.glb` is generated, not converted, so it ships its own manifest:

```bash
pnpm demo:glb     # writes valve.glb
pnpm demo:asset   # writes valve.asset.json from the GLB
```

This keeps the example on the same binding path (`assetId` → asset node → luma.gl node) as a converted STEP asset.
