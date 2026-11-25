/**
 * @twinkit/mcp — Model Context Protocol server for TwinKit.
 *
 * The package is importable so a host (Studio, a gateway, a test harness) can
 * mount the same tool surface without spawning a process.
 */
export { createTwinKitServer, SERVER_NAME, SERVER_VERSION } from './server.js';
export type { TwinKitServerOptions } from './server.js';
export { TwinWorkspace } from './workspace.js';
export type {
  AssetRecord,
  AssetSummary,
  AssemblyRecord,
  OpenAssemblyInput,
  RuntimeSession,
  WorkspaceSummary,
  WorkspaceWarning,
} from './workspace.js';
// Pose math is a core concern; re-exported here because it is the primitive
// behind `twinkit_set_joint`.
export { poseJoint } from '@twinkit/core';
export type { JointPose } from '@twinkit/core';
export { SAFETY_POSTURE } from './safety.js';
export { registerTools } from './tools.js';
export type { ToolOptions } from './tools.js';
export { registerResources } from './resources.js';
export { registerPrompts } from './prompts.js';
export { startHttpServer } from './http.js';
export type { HttpServerOptions } from './http.js';
