# @twinkit/core

Rendering engine package. Target stack: luma.gl + WebGPU, with a lightweight matrix/quaternion constraint solver.

**Phase 1 alpha status:** the package exports the scene-node shape, deterministic graph helpers (`buildSceneGraph`, `clampJointValue`, `findNodesByBinding`, `setJointValue`), asset binding (`resolveAssets`, `findAssetNode`, `assetsBounds`, `boundsCenter`, `boundsRadius`) and the joint solvers. `poseJoint` rotates about an axis; `poseJointWithConstraint` dispatches on the constraint — revolute rotates by degrees, prismatic translates by metres — and writes a column-major `localMatrix` onto the node. Both derive from the authored transform, so replaying a value is idempotent. Rendering lives in the host application (Studio, the examples); this package has no GPU device.

```ts
const resolution = resolveAssets(definition, manifests);
resolution.missingAssetIds; // ['lib_missing_v1']
resolution.unresolved;      // [{ nodeId, assetId, assetNodeId, reason: 'missing-asset-node' }]
resolution.bounds;          // union of declared asset bounds, for camera framing
```

`resolveAssets` never throws on a broken library: it reports `missing-asset` and `missing-asset-node` bindings so the host can decide whether to fail hard. `TwinRuntime` does fail hard, on purpose.

```ts
poseJointWithConstraint(node, { position, rotation }, constraint, 0.12);
// revolute: jointValue is degrees; prismatic: metres along the axis.
node.localMatrix; // column-major, derived from the authored pose
```

`poseJointWithConstraint` treats `fixed` and missing constraints as "record the value, do not move",
which is what a sensor bound to a signal needs.

Phase 2 will add:
- luma.gl device and model instantiation from asset IDs;
- instanced rendering for repeated parts.
