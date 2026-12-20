/**
 * L2 particle phases: where the medium markers sit on a path at replay time t.
 *
 * The phase is a **pure function of absolute time**, never an accumulator over
 * frames: `phase(t) = ∫_{t0}^{t} meanSpeed(u) du`. Scrubbing backwards or
 * jumping to any `t` therefore gives exactly the same particle positions, and
 * a paused replay costs nothing to keep still. Speed is piecewise linear
 * between frame times, so the trapezoid rule is the exact integral.
 *
 * Particles sit on the axis polyline with constant arc spacing; the phase
 * shifts them along the pipe. Nothing here touches a canvas or a GPU.
 */
import type { FlowNetwork, FlowSeries, FlowVec3 } from './flow.js';
import { sampleValue } from './flow-replay.js';
import { velocityChannels, type VelocityChannels } from './flow-arrows.js';

export interface FlowParticle {
  pathId: string;
  /** Arc length from the first axis sample, metres. */
  arc: number;
  position: FlowVec3;
  /** Mean speed over the path's samples at t, m/s. */
  speed: number;
}

export interface ParticleLayoutOptions {
  /** Rest spacing between particles along the axis, metres. Default 0.15. */
  spacing?: number;
}

/** Cumulative arc length at each axis sample; first entry is 0. */
export function pathArcLengths(axis: readonly FlowVec3[]): number[] {
  const lengths: number[] = [0];
  for (let i = 1; i < axis.length; i += 1) {
    const a = axis[i - 1]!;
    const b = axis[i]!;
    lengths.push(lengths[i - 1]! + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
  }
  return lengths;
}

/** Point on the axis polyline at arc distance `arc` (clamped to the range). */
export function pointAtArc(axis: readonly FlowVec3[], lengths: readonly number[], arc: number): FlowVec3 {
  const total = lengths[lengths.length - 1] ?? 0;
  if (total <= 0 || axis.length === 1) return axis[0] ?? [0, 0, 0];
  const distance = Math.max(0, Math.min(total, arc));
  for (let i = 1; i < axis.length; i += 1) {
    const a = axis[i - 1]!;
    const b = axis[i]!;
    if (distance <= lengths[i]! || i === axis.length - 1) {
      const span = lengths[i]! - lengths[i - 1]!;
      const k = span > 0 ? (distance - lengths[i - 1]!) / span : 0;
      return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
    }
  }
  return axis[axis.length - 1]!;
}

/** Mean speed over all samples of one path at absolute time t. */
export function meanSpeedAt(
  network: FlowNetwork,
  series: FlowSeries,
  pathIndex: number,
  t: number,
): number {
  const channels = velocityChannels(network);
  if (!channels) return 0;
  const start = network.sampleOffsets[pathIndex]!;
  const end = network.sampleOffsets[pathIndex + 1]!;
  const samples = end - start;
  if (samples <= 0) return 0;
  let total = 0;
  for (let sample = start; sample < end; sample += 1) {
    total += Math.hypot(
      sampleValue(series, channels.x, sample, t),
      sampleValue(series, channels.y, sample, t),
      sampleValue(series, channels.z, sample, t),
    );
  }
  return total / samples;
}

/** Mean speed at one recorded frame, read straight from the series values. */
function frameMeanSpeed(series: FlowSeries, channels: VelocityChannels, frame: number, start: number, end: number): number {
  const { sampleCount, channelCount } = series.header;
  const frameBase = frame * sampleCount * channelCount;
  let total = 0;
  for (let sample = start; sample < end; sample += 1) {
    const base = frameBase + sample * channelCount;
    total += Math.hypot(
      series.values[base + channels.x]!,
      series.values[base + channels.y]!,
      series.values[base + channels.z]!,
    );
  }
  return (end - start) > 0 ? total / (end - start) : 0;
}

/**
 * Arc distance travelled from t0 to t, metres: the exact integral of
 * piecewise-linear mean speed. Clamped to `[t0, tN]` — no extrapolation.
 * Time travel returns the same value because nothing is accumulated outside.
 */
export function flowPhaseAt(network: FlowNetwork, series: FlowSeries, pathIndex: number, t: number): number {
  const channels = velocityChannels(network);
  if (!channels) return 0;
  const start = network.sampleOffsets[pathIndex]!;
  const end = network.sampleOffsets[pathIndex + 1]!;
  const times = series.times;
  if (times.length === 0 || end <= start) return 0;
  const t0 = times[0]!;
  const tN = times[times.length - 1]!;
  if (t <= t0) return 0;
  const target = Math.min(t, tN);
  if (times.length === 1) return 0;

  let phase = 0;
  let previousSpeed = frameMeanSpeed(series, channels, 0, start, end);
  for (let frame = 1; frame < times.length; frame += 1) {
    const previousTime = times[frame - 1]!;
    const time = times[frame]!;
    const speed = frameMeanSpeed(series, channels, frame, start, end);
    const span = time - previousTime;
    if (target >= time) {
      phase += ((previousSpeed + speed) / 2) * span;
    } else {
      const dt = target - previousTime;
      const partial = span > 0 ? previousSpeed + ((speed - previousSpeed) * dt) / span : previousSpeed;
      phase += ((previousSpeed + partial) / 2) * dt;
      break;
    }
    previousSpeed = speed;
  }
  return phase;
}

/**
 * Place particles along every path at time t. Evenly spaced (spacing derived
 * from `spacing` and the actual polyline length), shifted by the phase modulo
 * one spacing, so a moving flow never produces or destroys particles.
 */
export function layoutParticles(
  network: FlowNetwork,
  series: FlowSeries,
  t: number,
  options: ParticleLayoutOptions = {},
): FlowParticle[] {
  const channels = velocityChannels(network);
  if (!channels) return [];
  const spacing = Math.max(0.01, options.spacing ?? 0.15);
  const particles: FlowParticle[] = [];
  for (let pathIndex = 0; pathIndex < network.paths.length; pathIndex += 1) {
    const path = network.paths[pathIndex]!;
    const lengths = pathArcLengths(path.axis);
    const total = lengths[lengths.length - 1] ?? 0;
    if (total <= 0) continue;
    const count = Math.max(1, Math.floor(total / spacing));
    const step = total / count;
    const phase = flowPhaseAt(network, series, pathIndex, t);
    const speed = meanSpeedAt(network, series, pathIndex, t);
    const offset = phase % step;
    for (let k = 0; k < count; k += 1) {
      const arc = (k * step + offset) % total;
      particles.push({
        pathId: path.id,
        arc,
        position: pointAtArc(path.axis, lengths, arc),
        speed,
      });
    }
  }
  return particles;
}
