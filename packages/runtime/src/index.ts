import { buildSceneGraph, findNodesByBinding, setJointValue, type SceneNode } from '@twinkit/core';
import {
  isControlRequestPayload,
  isTelemetryPayload,
  parseAssemblyDefinition,
  type AssemblyDefinition,
  type ControlRequestPayload,
  type TelemetryPayload,
} from '@twinkit/protocol';

export interface RuntimeOptions {
  /** Parsed JSON, or an untrusted value that must be validated by the runtime. */
  definition: unknown;
  /**
   * Transport for control requests. The implementation MUST post to the
   * business backend over an authenticated channel. It must never talk to a
   * PLC or gateway directly.
   */
  onControlRequest?: (request: ControlRequestPayload) => void;
}

/**
 * Phase 0 runtime shell: validates definitions, builds the scene graph and
 * applies telemetry to bound joints. Renderer and CesiumJS handoff are not
 * implemented yet.
 */
export class TwinRuntime {
  readonly definition: AssemblyDefinition;
  readonly scene: SceneNode[];

  private readonly onControlRequest?: (request: ControlRequestPayload) => void;

  constructor(options: RuntimeOptions) {
    this.definition = parseAssemblyDefinition(options.definition);
    this.scene = buildSceneGraph(this.definition);
    this.onControlRequest = options.onControlRequest;
  }

  /** Apply a telemetry frame to all nodes bound to its signal. */
  applyTelemetry(payload: TelemetryPayload | unknown): SceneNode[] {
    if (!isTelemetryPayload(payload)) {
      throw new TypeError('Invalid telemetry payload.');
    }
    const targets = findNodesByBinding(this.scene, payload.signal);
    for (const node of targets) setJointValue(node, payload.value);
    return targets;
  }

  /**
   * Emit a control request through the configured transport. Validation of
   * permissions and business state belongs to the backend, not here.
   */
  requestControl(payload: ControlRequestPayload | unknown): void {
    if (!isControlRequestPayload(payload)) {
      throw new TypeError('Invalid control request payload.');
    }
    if (!this.scene.some((node) => node.id === payload.nodeId)) {
      throw new Error(`Unknown node: ${payload.nodeId}`);
    }
    if (!this.onControlRequest) {
      throw new Error('No control transport configured.');
    }
    this.onControlRequest(payload);
  }
}
