/**
 * `@twinkit/viewport` — what both front-ends render into.
 *
 * Everything here is presentation. Nothing in this package reads or writes an
 * assembly definition; it takes nodes with matrices and draws them.
 */
export type { Backend, RenderDevice } from './device.js';
export { createRenderDevice } from './device.js';
export { configureDraco } from './draco.js';
export { FlowExecutor } from './flow-executor.js';
export type { FlowComputeOptions, FlowResult, FlowWorkerFactory } from './flow-executor.js';
export { PressureExecutor } from './pressure-executor.js';
export type { PressureComputeOptions, PressureResult } from './pressure-executor.js';
export { FLOW_GRID_MAX, PRESSURE_GRID_DEFAULT, PRESSURE_GRID_RESOLUTIONS, flowGrid, flowSpeeds, pressureColor, pressureGrid, pressureRange } from './pressure-grid.js';

export type { LoadedAsset, ViewportAsset } from './assets.js';
export { loadViewportAsset } from './assets.js';

export {
  clampDistance,
  clampPitch,
  DISTANCE_RANGE,
  easeInOutCubic,
  FIT_MARGIN,
  fitDistance,
  FOV,
  HOME_ORBIT,
  orbitFromPose,
  OrbitCamera,
  ORBIT_SENSITIVITY,
  PITCH_RANGE,
  poseFromOrbit,
  shortestAngleDelta,
  thumbnailOrbit,
  VIEW_ANGLES,
  ZOOM_SENSITIVITY,
} from './camera.js';
export type { CameraPose, OrbitGoal, OrbitState, StandardView } from './camera.js';

export {
  niceNumber,
  PART_PALETTE,
  partColor,
  partIndex,
  pixelScale,
  srgbToLinear,
  stageLayout,
  STAGE_AXIS_X_COLOR,
  STAGE_AXIS_Z_COLOR,
  STAGE_CLEAR_COLOR,
  STAGE_GROUND_COLOR,
  STAGE_LIGHTING,
  STAGE_LINE_COLOR,
} from './look.js';
export type { StageLayout, StageLight } from './look.js';

export { projectOnScreen, rayBox, subtreeBounds, transformBox, unproject, viewRay } from './picking.js';
export type { ViewRay, WorldBox } from './picking.js';

export { PartPreview } from './preview.js';
export type { PartPreviewOptions, PreviewResult } from './preview.js';

export { SelectionOutline } from './outline.js';
export { StageGround } from './stage-ground.js';
export { Stage } from './stage.js';
export type { OverlayView, SectionState, StageNode, StageOptions } from './stage.js';

export { ToolRail } from './rail.js';
export type { PressureFieldMode, RailPressureTarget, RailTarget } from './rail.js';

export { ViewCube } from './view-cube.js';
export type { ViewCubeOptions } from './view-cube.js';
