# @twinkit/core

Rendering engine package. Target stack: luma.gl + WebGPU, with a lightweight matrix/quaternion constraint solver.

**Phase 0 status:** the package exports the scene-node shape and deterministic helpers (`buildSceneGraph`, `clampJointValue`, `findNodesByBinding`, `setJointValue`). No GPU renderer, animation loop or constraint matrix solver exists yet. Do not treat this package as a usable engine.

Phase 1 will add:
- luma.gl device and model instantiation from asset IDs;
- instanced rendering for repeated parts;
- revolute and prismatic solver integrated with the scene graph.
