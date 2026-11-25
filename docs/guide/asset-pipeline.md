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

## What the manifest guarantees

- **Metres.** The STEP reader is asked for metres; a manifest reporting anything other than `m` is rejected.
- **Stable ids.** Every STEP occurrence gets a hash-based id, so renaming a part in CAD does not break scene-graph references. The authored name stays available for humans.
- **Measured bounds.** Bounds are computed from the produced GLB's `POSITION` accessors and node transforms — never from the source file — and are used for camera framing.
- **Hashes.** `source.sha256` and `glb.sha256` make a stale asset detectable.
- **Triangle budget.** `triangleCount` lets the runtime refuse assets that exceed a project budget.
- **Anchors, with provenance.** Each part gets seven anchors — six face centres and the centre — derived from that part's own local bounds and marked `derived: true`. Snapping uses them; Studio shows the marker, because a derived face is a guess. Pass `--anchors anchors.json` to supply real mating faces instead; authored anchors replace derived ones with the same id.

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
2. **Names come from the CAD tree.** A part may be named `unnamed` when the STEP has no product name. Bind by occurrence id when the name is unstable.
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

## Demo asset

`examples/joint-animation/valve.glb` is generated, not converted, so it ships its own manifest:

```bash
pnpm demo:glb     # writes valve.glb
pnpm demo:asset   # writes valve.asset.json from the GLB
```

This keeps the example on the same binding path (`assetId` → asset node → luma.gl node) as a converted STEP asset.
