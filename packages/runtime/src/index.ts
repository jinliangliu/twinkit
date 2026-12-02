import {
  buildSceneGraph,
  findJointConstraint,
  findNodesByBinding,
  poseJointWithConstraint,
  resolveAssets,
  type AssetResolution,
  type AuthoredPose,
  type JointPose,
  type SceneNode,
} from '@twinkit/core';
import {
  isControlRequestPayload,
  isTelemetryPayload,
  parseAssemblyDefinition,
  parseAssetManifest,
  type AssemblyDefinition,
  type AssetBounds,
  type AssetManifest,
  type Constraint,
  type ControlRequestPayload,
  type Quat,
  type TelemetryPayload,
  type Vec3,
} from '@twinkit/protocol';

export interface RuntimeOptions {
  /** Parsed JSON, or an untrusted value that must be validated by the runtime. */
  definition: unknown;
  /** Untrusted asset manifests; every entry is validated before use. */
  assets?: unknown[];
  /**
   * Transport for control requests. The implementation MUST post to the
   * business backend over an authenticated channel. It must never talk to a
   * PLC or gateway directly.
   */
  onControlRequest?: (request: ControlRequestPayload) => unknown | Promise<unknown>;
}

/** Pose of one joint after a frame was applied. */
export interface JointState {
  nodeId: string;
  /** Effective value: degrees for revolute, metres for prismatic. */
  jointValue: number;
  position: Vec3;
  rotation: Quat;
  localMatrix: number[] | undefined;
}

/**
 * Phase 1 runtime shell: validates definitions and assets, builds the scene
 * graph and applies telemetry to bound joints. Rendering and CesiumJS handoff
 * belong to the host application.
 */
export class TwinRuntime {
  readonly definition: AssemblyDefinition;
  readonly scene: SceneNode[];
  readonly assetResolution: AssetResolution;
  readonly assets: Map<string, AssetManifest>;
  readonly bounds?: AssetBounds;

  private readonly onControlRequest?: (request: ControlRequestPayload) => unknown | Promise<unknown>;
  /**
   * Rotation and position as authored in the definition, captured before any
   * frame is applied. Every pose is derived from these, never from the
   * previous frame, so applying a frame twice — or applying them out of
   * order — cannot drift. Position matters once a prismatic joint translates.
   */
  private readonly authoredRotations = new Map<string, Quat>();
  private readonly authoredPositions = new Map<string, Vec3>();

  constructor(options: RuntimeOptions) {
    this.definition = parseAssemblyDefinition(options.definition);
    const manifests = (options.assets ?? []).map(parseAssetManifest);
    this.assetResolution = resolveAssets(this.definition, manifests);
    this.assets = this.assetResolution.assets;
    this.bounds = this.assetResolution.bounds;
    this.scene = buildSceneGraph(this.definition);
    for (const node of this.definition.nodes) {
      this.authoredRotations.set(node.id, [...node.transform.rotation] as Quat);
      this.authoredPositions.set(node.id, [...node.transform.position] as Vec3);
    }
    this.onControlRequest = options.onControlRequest;
  }

  /** Asset id declared by a definition node. */
  assetIdOf(nodeId: string): string | undefined {
    return this.definition.nodes.find((node) => node.id === nodeId)?.assetId;
  }

  /**
   * Name of the node to look up inside the asset document. Prefers the node
   * resolved from `assetNodeId`, so a renamed occurrence still resolves through
   * its stable id. Returns undefined when the binding did not resolve.
   */
  assetNodeName(nodeId: string): string | undefined {
    const binding = this.assetResolution.bindings.find((item) => item.nodeId === nodeId);
    if (!binding) return undefined;
    if (!binding.assetNode) return binding.asset.rootId;
    return binding.assetNode.name ?? binding.assetNode.id;
  }

  /** Asset document that a definition node instantiates. */
  assetFor(nodeId: string): AssetManifest | undefined {
    return this.assetResolution.bindings.find((item) => item.nodeId === nodeId)?.asset;
  }

  /** Fails loudly when the definition references assets that do not exist. */
  assertAssetsResolved(): void {
    const { unresolved } = this.assetResolution;
    if (unresolved.length === 0) return;
    const detail = unresolved
      .map((item) => `${item.nodeId} -> ${item.assetId}${item.assetNodeId ? `#${item.assetNodeId}` : ''} (${item.reason})`)
      .join(', ');
    throw new Error(`Unresolved asset bindings: ${detail}`);
  }

  /** Rotation the designer authored, before any telemetry moved the node. */
  authoredRotationOf(nodeId: string): Quat | undefined {
    return this.authoredRotations.get(nodeId);
  }

  /** Placement the designer authored, before any telemetry moved the node. */
  authoredPoseOf(nodeId: string): AuthoredPose | undefined {
    const position = this.authoredPositions.get(nodeId);
    const rotation = this.authoredRotations.get(nodeId);
    return position && rotation ? { position, rotation } : undefined;
  }

  /**
   * Move one joint to an absolute value and update its local matrix.
   *
   * A revolute constraint takes degrees, a prismatic constraint takes metres;
   * both are clamped to the declared limits. The pose is derived from the
   * authored placement, so the call is idempotent. Pass `axis` to move a node
   * that carries no constraint at all.
   */
  poseNode(nodeId: string, value: number, axis?: Vec3): JointPose {
    const node = this.scene.find((candidate) => candidate.id === nodeId);
    if (!node) {
      throw new Error(`Unknown node: ${nodeId}`);
    }

    let constraint = findJointConstraint(node);
    if (axis) {
      const override: Constraint = { type: 'revolute', axis: [...axis] as Vec3 };
      constraint = constraint ? { ...constraint, axis: [...axis] as Vec3 } : override;
    }
    if (!constraint) {
      throw new Error(`Node "${nodeId}" has no joint constraint; pass an axis to move it explicitly.`);
    }

    const authored = this.authoredPoseOf(nodeId) ?? { position: node.position, rotation: node.rotation };
    return poseJointWithConstraint(node, authored, constraint, value);
  }

  /** Current pose of every node, for HUDs, inspectors and agents. */
  jointStates(): JointState[] {
    return this.scene.map((node) => ({
      nodeId: node.id,
      jointValue: node.jointValue,
      position: node.position,
      rotation: node.rotation,
      localMatrix: node.localMatrix,
    }));
  }

  /**
   * Apply a telemetry frame to all nodes bound to its signal.
   *
   * Revolute joints rotate, prismatic joints translate, so `localMatrix` is
   * render-ready when this returns. The value is in the joint's own unit:
   * degrees for revolute, metres for prismatic.
   */
  applyTelemetry(payload: TelemetryPayload | unknown): SceneNode[] {
    if (!isTelemetryPayload(payload)) {
      throw new TypeError('Invalid telemetry payload.');
    }
    const targets = findNodesByBinding(this.scene, payload.signal);
    for (const node of targets) {
      const constraint = findJointConstraint(node);
      const authored = this.authoredPoseOf(node.id) ?? { position: node.position, rotation: node.rotation };
      poseJointWithConstraint(node, authored, constraint, payload.value);
    }
    return targets;
  }

  /**
   * Emit a control request through the configured transport. Validation of
   * permissions and business state belongs to the backend, not here.
   */
  requestControl(payload: ControlRequestPayload | unknown): unknown | Promise<unknown> {
    if (!isControlRequestPayload(payload)) {
      throw new TypeError('Invalid control request payload.');
    }
    if (!this.scene.some((node) => node.id === payload.nodeId)) {
      throw new Error(`Unknown node: ${payload.nodeId}`);
    }
    if (!this.onControlRequest) {
      throw new Error('No control transport configured.');
    }
    // The transport's answer belongs to the caller: without a receipt the UI
    // can only say "sent", which is not the same as "accepted".
    return this.onControlRequest(payload);
  }
}

// Telemetry transport lives in its own module; re-exported so `@twinkit/runtime`
// is the single import a host application needs.
export * from './telemetry.js';
// The macro/micro coordinate contract: WGS84 site → scene → ECEF, and back.
export * from './georeference.js';
// The camera half: ECEF pose ↔ scene look-at, plus the switch hysteresis.
export * from './handoff.js';
// Hosts may need the same deterministic sampling the Studio preview uses
// (for example a twin service broadcasting a published clip). Keep one math
// implementation instead of re-deriving motion in every process.
export { sampleMotionClip, type MotionFrame } from '@twinkit/core';
