# @twinkit/core

Rendering engine package. Target stack: luma.gl + WebGPU, with a lightweight matrix/quaternion constraint solver.

**Phase 1 alpha status:** the package exports the scene-node shape, deterministic graph helpers (`buildSceneGraph`, `clampJointValue`, `findNodesByBinding`, `setJointValue`), asset binding (`resolveAssets`, `findAssetNode`, `assetsBounds`, `boundsCenter`, `boundsRadius`) and a pure-math `JointController`. The controller converts degrees to a local quaternion around a normalized axis, enforces limits, and writes a column-major `localMatrix` onto the child node. No GPU renderer or animation loop exists yet. Do not treat this package as a usable engine.

```ts
const resolution = resolveAssets(definition, manifests);
resolution.missingAssetIds; // ['lib_missing_v1']
resolution.unresolved;      // [{ nodeId, assetId, assetNodeId, reason: 'missing-asset-node' }]
resolution.bounds;          // union of declared asset bounds, for camera framing
```

`resolveAssets` never throws on a broken library: it reports `missing-asset` and `missing-asset-node` bindings so the host can decide whether to fail hard. `TwinRuntime` does fail hard, on purpose.

Phase 2 will add:
- luma.gl device and model instantiation from asset IDs;
- instanced rendering for repeated parts;
- revolute and prismatic solver integrated with the scene graph.
