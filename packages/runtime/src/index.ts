import {
  buildSceneGraph,
  findJointConstraint,
  findNodesByBinding,
  poseJoint,
  resolveAssets,
  setJointValue,
  type AssetResolution,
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
  onControlRequest?: (request: ControlRequestPayload) => void;
}

/** Pose of one joint after a frame was applied. */
export interface JointState {
  nodeId: string;
  jointValue: number;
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

  private readonly onControlRequest?: (request: ControlRequestPayload) => void;
  /**
   * Rotation as authored in the definition, captured before any frame is
   * applied. Every pose is derived from this, never from the previous frame,
   * so applying a frame twice — or applying them out of order — cannot drift.
   */
  private readonly authoredRotations = new Map<string, Quat>();

  constructor(options: RuntimeOptions) {
    this.definition = parseAssemblyDefinition(options.definition);
    const manifests = (options.assets ?? []).map(parseAssetManifest);
    this.assetResolution = resolveAssets(this.definition, manifests);
    this.assets = this.assetResolution.assets;
    this.bounds = this.assetResolution.bounds;
    this.scene = buildSceneGraph(this.definition);
    for (const node of this.definition.nodes) {
      this.authoredRotations.set(node.id, [...node.transform.rotation] as Quat);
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

  /**
   * Rotate one joint to an absolute angle in degrees and update its local
   * matrix. Derived from the authored rotation, so it is idempotent. Throws
   * for an unknown node; a prismatic joint has no rotation to solve for.
   */
  poseNode(nodeId: string, degrees: number, axis?: Vec3): JointPose {
    const node = this.scene.find((candidate) => candidate.id === nodeId);
    if (!node) {
      throw new Error(`Unknown node: ${nodeId}`);
    }

    const constraint = findJointConstraint(node);
    if (constraint?.type === 'prismatic') {
      throw new Error(`Node "${nodeId}" is prismatic; TwinKit poses revolute joints only.`);
    }

    const resolvedAxis = axis ?? constraint?.axis;
    const authored = this.authoredRotations.get(nodeId) ?? node.rotation;
    return poseJoint(node, authored, resolvedAxis, degrees);
  }

  /** Current pose of every node, for HUDs, inspectors and agents. */
  jointStates(): JointState[] {
    return this.scene.map((node) => ({
      nodeId: node.id,
      jointValue: node.jointValue,
      rotation: node.rotation,
      localMatrix: node.localMatrix,
    }));
  }

  /**
   * Apply a telemetry frame to all nodes bound to its signal.
   *
   * Revolute joints are posed, so `localMatrix` is render-ready when this
   * returns. Prismatic joints record the value but keep their authored
   * placement until translation support lands.
   */
  applyTelemetry(payload: TelemetryPayload | unknown): SceneNode[] {
    if (!isTelemetryPayload(payload)) {
      throw new TypeError('Invalid telemetry payload.');
    }
    const targets = findNodesByBinding(this.scene, payload.signal);
    for (const node of targets) {
      const constraint = findJointConstraint(node);
      if (constraint?.type === 'prismatic') {
        setJointValue(node, payload.value);
        continue;
      }
      const authored = this.authoredRotations.get(node.id) ?? node.rotation;
      poseJoint(node, authored, constraint?.axis, payload.value);
    }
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

// Telemetry transport lives in its own module; re-exported so `@twinkit/runtime`
// is the single import a host application needs.
export * from './telemetry.js';
