# @twinkit/core

Rendering engine package. Target stack: luma.gl + WebGPU, with a lightweight matrix/quaternion constraint solver.

**Phase 0 status:** the package exports the scene-node shape, deterministic graph helpers (`buildSceneGraph`, `clampJointValue`, `findNodesByBinding`, `setJointValue`) and a pure-math `JointController`. The controller converts degrees to a local quaternion around a normalized axis, enforces limits, and writes a column-major `localMatrix` onto the child node. No GPU renderer or animation loop exists yet. Do not treat this package as a usable engine.

Phase 1 will add:
- luma.gl device and model instantiation from asset IDs;
- instanced rendering for repeated parts;
- revolute and prismatic solver integrated with the scene graph.
