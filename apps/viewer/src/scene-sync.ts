import { parseAssemblyDefinition, parseAssetManifest, type AssemblyDefinition, type AssetManifest } from '@twinkit/protocol';

export interface TwinState {
  sceneId: string;
  assemblyId: string;
  version: string;
  frames: number;
  telemetryStatus: 'idle' | 'fresh' | 'stale' | 'unknown';
  control?: { enabled: boolean; nodes: string[] };
  motion?: {
    enabled: boolean;
    playing: boolean;
    time: number;
    duration: number;
    loop: 'once' | 'loop' | 'pingpong';
    overridden: boolean;
  };
  joints: { nodeId: string; jointValue?: number; localMatrix?: number[] }[];
}

export interface SceneSnapshot {
  sceneId: string;
  definition: AssemblyDefinition;
  catalog: AssetManifest[];
  state: TwinState;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseTwinState(value: unknown): TwinState {
  if (!record(value) || typeof value.sceneId !== 'string' || !/^[a-f0-9]{64}$/.test(value.sceneId) ||
      typeof value.assemblyId !== 'string' || typeof value.version !== 'string' ||
      typeof value.frames !== 'number' || !Number.isSafeInteger(value.frames) || value.frames < 0 || !Array.isArray(value.joints)) {
    throw new Error('Invalid Twin pose or scene identifier.');
  }
  const joints = value.joints.map((joint: unknown): TwinState['joints'][number] => {
    if (!record(joint) || typeof joint.nodeId !== 'string') throw new Error('Invalid Twin pose node.');
    const matrix = joint.localMatrix;
    const value = joint.jointValue;
    const jointValue = typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    if (matrix === undefined) return { nodeId: joint.nodeId, ...(jointValue === undefined ? {} : { jointValue }) };
    if (!Array.isArray(matrix) || matrix.length !== 16 || !matrix.every((entry: unknown) => typeof entry === 'number' && Number.isFinite(entry))) {
      throw new Error('Invalid Twin pose matrix.');
    }
    return { nodeId: joint.nodeId, ...(jointValue === undefined ? {} : { jointValue }), localMatrix: matrix };
  });
  const status = value.telemetryStatus;
  if (status !== undefined && status !== 'idle' && status !== 'fresh' && status !== 'stale') {
    throw new Error('Invalid Twin telemetry status.');
  }
  let control: TwinState['control'];
  const rawControl = value.control;
  if (record(rawControl)) {
    if (typeof rawControl['enabled'] !== 'boolean' || !Array.isArray(rawControl['nodes']) ||
        !rawControl['nodes'].every((node) => typeof node === 'string')) {
      throw new Error('Invalid Twin control capabilities.');
    }
    control = { enabled: rawControl['enabled'], nodes: rawControl['nodes'] as string[] };
  }
  let motion: TwinState['motion'];
  const rawMotion = value.motion;
  if (record(rawMotion)) {
    const { enabled, playing, time, duration, loop, overridden } = rawMotion;
    if (typeof enabled !== 'boolean' || typeof playing !== 'boolean' ||
        typeof time !== 'number' || !Number.isFinite(time) ||
        typeof duration !== 'number' || !Number.isFinite(duration) ||
        (loop !== 'once' && loop !== 'loop' && loop !== 'pingpong') ||
        typeof overridden !== 'boolean') {
      throw new Error('Invalid Twin motion status.');
    }
    motion = { enabled, playing, time, duration, loop, overridden };
  }
  return {
    sceneId: value.sceneId,
    assemblyId: value.assemblyId,
    version: value.version,
    frames: value.frames,
    joints,
    telemetryStatus: status ?? 'unknown',
    ...(control ? { control } : {}),
    ...(motion ? { motion } : {}),
  };
}

export function parseSceneSnapshot(value: unknown): SceneSnapshot {
  if (!record(value) || !Array.isArray(value.catalog)) throw new Error('Invalid Twin scene snapshot.');
  const definition = parseAssemblyDefinition(value.definition);
  const state = parseTwinState(value.state);
  if (state.sceneId !== value.sceneId || definition.assemblyId !== state.assemblyId || definition.version !== state.version) {
    throw new Error('Twin snapshot and pose do not match.');
  }
  return { sceneId: state.sceneId, definition, catalog: value.catalog.map(parseAssetManifest), state };
}

type Status =
  | { kind: 'loading'; target?: TwinState }
  | { kind: 'current' }
  | { kind: 'failed'; target?: TwinState; message: string };

interface SceneSyncOptions<T> {
  load(): Promise<SceneSnapshot>;
  prepare(snapshot: SceneSnapshot): Promise<T>;
  commit(candidate: T, pose: TwinState): void;
  discard(candidate: T): void;
  apply(pose: TwinState): void;
  onStatus(status: Status): void;
}

/** One candidate at a time; only the synchronously committed scene receives pose updates. */
export class SceneSync<T> {
  private displayed: string | undefined;
  private latest: TwinState | undefined;
  private expected: string | undefined;
  private revision = 0;
  private sequence = 0;
  private failed = false;
  private job: Promise<void> | undefined;
  private requested = false;
  private readonly options: SceneSyncOptions<T>;

  constructor(options: SceneSyncOptions<T>) {
    this.options = options;
  }

  receive(pose: TwinState): Promise<void> {
    this.sequence++;
    this.latest = pose;
    if (this.expected !== pose.sceneId) {
      this.expected = pose.sceneId;
      this.revision++;
      this.failed = false;
    }
    if (pose.sceneId === this.displayed) {
      this.requested = false;
      this.options.apply(pose);
      this.options.onStatus({ kind: 'current' });
    } else if (!this.failed && !this.job) {
      return this.retry();
    }
    return this.job ?? Promise.resolve();
  }

  retry(): Promise<void> {
    if (this.job) return this.job;
    this.failed = false;
    this.requested = true;
    this.job = Promise.resolve().then(() => this.drain()).finally(() => { this.job = undefined; });
    return this.job;
  }

  private async drain(): Promise<void> {
    while (this.requested) {
      this.requested = false;
      const revision = this.revision;
      const sequence = this.sequence;
      let target = this.latest;
      this.options.onStatus({ kind: 'loading', target });
      try {
        const snapshot = await this.options.load();
        if (this.revision !== revision && this.expected !== snapshot.sceneId) {
          this.requested = this.expected !== this.displayed;
          continue;
        }
        const preparedRevision = this.revision;
        target = snapshot.state;
        this.expected = snapshot.sceneId;
        if (snapshot.sceneId === this.displayed) {
          this.options.apply(this.bestPose(snapshot, sequence));
          this.options.onStatus({ kind: 'current' });
          continue;
        }
        this.options.onStatus({ kind: 'loading', target });
        const candidate = await this.options.prepare(snapshot);
        if (this.revision !== preparedRevision && this.expected !== snapshot.sceneId) {
          this.options.discard(candidate);
          this.requested = this.expected !== this.displayed;
          continue;
        }
        this.options.commit(candidate, this.bestPose(snapshot, sequence));
        this.displayed = snapshot.sceneId;
        this.options.onStatus({ kind: 'current' });
      } catch (error) {
        if (this.revision !== revision && this.expected !== target?.sceneId) {
          this.requested = this.expected !== this.displayed;
          continue;
        }
        this.failed = true;
        this.options.onStatus({ kind: 'failed', target, message: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private bestPose(snapshot: SceneSnapshot, sequence: number): TwinState {
    const latest = this.latest;
    // Expiry can change freshness without increasing the frame count.
    return latest?.sceneId === snapshot.sceneId && (this.sequence !== sequence || latest.frames > snapshot.state.frames)
      ? latest : snapshot.state;
  }
}
