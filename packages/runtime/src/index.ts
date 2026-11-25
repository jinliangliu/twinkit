import {
  buildSceneGraph,
  findNodesByBinding,
  resolveAssets,
  setJointValue,
  type AssetResolution,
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
  type TelemetryPayload,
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

  constructor(options: RuntimeOptions) {
    this.definition = parseAssemblyDefinition(options.definition);
    const manifests = (options.assets ?? []).map(parseAssetManifest);
    this.assetResolution = resolveAssets(this.definition, manifests);
    this.assets = this.assetResolution.assets;
    this.bounds = this.assetResolution.bounds;
    this.scene = buildSceneGraph(this.definition);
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
