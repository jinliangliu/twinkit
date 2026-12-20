/**
 * L1 flow arrows: a deterministic layout for velocity samples along a path.
 *
 * DOM-free and renderer-free. Given a parsed network + series and a replay
 * time, it answers "where is each arrow, which way does it point, how long is
 * it and how fast is the medium". The shop drawing concern — the arrow must
 * stay inside the pipe — is enforced here, not left to a renderer:
 *
 *   halfLength * sin(theta) <= innerRadius
 *
 * where theta is the angle between the arrow and the local pipe tangent. An
 * arrow that is parallel to the pipe (sin=0) may be long; a radial one is
 * capped so its tip never pierces the wall.
 */
import type { FlowNetwork, FlowSeries, FlowVec3 } from './flow.js';
import { sampleValue } from './flow-replay.js';

export interface VelocityChannels {
  x: number;
  y: number;
  z: number;
}

export interface FlowArrow {
  sampleIndex: number;
  pathId: string;
  /** Arrow centre on the pipe axis, metres. */
  position: FlowVec3;
  /** Unit velocity direction. */
  direction: FlowVec3;
  /** Speed magnitude, m/s. */
  speed: number;
  /** Half of the full arrow length, metres; already clamped to the pipe. */
  halfLength: number;
}

/** Find the single velocity vector group (x/y/z column indices), if any. */
export function velocityChannels(network: FlowNetwork): VelocityChannels | undefined {
  let x = -1;
  let y = -1;
  let z = -1;
  network.channels.forEach((channel, index) => {
    if (channel.kind !== 'velocity' || !channel.vector) return;
    if (channel.vector.component === 'x') x = index;
    else if (channel.vector.component === 'y') y = index;
    else z = index;
  });
  return x >= 0 && y >= 0 && z >= 0 ? { x, y, z } : undefined;
}

/** Min/max speed across every frame of the series, for a stable colour scale. */
export function speedRange(network: FlowNetwork, series: FlowSeries): [number, number] {
  const channels = velocityChannels(network);
  if (!channels) return [0, 1];
  let min = Infinity;
  let max = -Infinity;
  const { frameCount, sampleCount, channelCount } = series.header;
  const stride = sampleCount * channelCount;
  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let sample = 0; sample < sampleCount; sample += 1) {
      const base = frame * stride + sample * channelCount;
      const speed = Math.hypot(
        series.values[base + channels.x]!,
        series.values[base + channels.y]!,
        series.values[base + channels.z]!,
      );
      if (speed < min) min = speed;
      if (speed > max) max = speed;
    }
  }
  return min === Infinity ? [0, 1] : [min, max];
}

const crossMagnitude = (a: FlowVec3, b: FlowVec3): number =>
  Math.hypot(
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  );

const sub = (a: FlowVec3, b: FlowVec3): FlowVec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/** Local unit tangent of a path at one axis sample, or undefined mid-pipe with one point. */
function tangentAt(axis: readonly FlowVec3[], index: number): FlowVec3 | undefined {
  const previous = axis[Math.max(0, index - 1)]!;
  const next = axis[Math.min(axis.length - 1, index + 1)]!;
  const delta = sub(next, previous);
  const length = Math.hypot(delta[0], delta[1], delta[2]);
  return length > 1e-9 ? [delta[0] / length, delta[1] / length, delta[2] / length] : undefined;
}

export interface LayoutArrowOptions {
  /** Colour-scale range for the speed; defaults to the whole series. */
  speedRange?: [number, number];
  /** Arrow may never exceed this fraction of the pipe radius when radial. Default 1. */
  radialFraction?: number;
}

/**
 * Layout every arrow at replay time `t`. Zero or non-finite speeds are
 * skipped: an arrow with no direction would be a lie.
 */
export function layoutFlowArrows(
  network: FlowNetwork,
  series: FlowSeries,
  t: number,
  options: LayoutArrowOptions = {},
): FlowArrow[] {
  const channels = velocityChannels(network);
  if (!channels) return [];
  const [speedMin, speedMax] = options.speedRange ?? speedRange(network, series);
  const radialFraction = Math.max(0.05, Math.min(1, options.radialFraction ?? 1));
  const arrows: FlowArrow[] = [];

  for (let pathIndex = 0; pathIndex < network.paths.length; pathIndex += 1) {
    const path = network.paths[pathIndex]!;
    const start = network.sampleOffsets[pathIndex]!;
    const end = network.sampleOffsets[pathIndex + 1]!;
    const radialLimit = path.innerRadius * radialFraction;

    for (let sample = start; sample < end; sample += 1) {
      const local = sample - start;
      const position = path.axis[local];
      if (!position) continue;
      const vx = sampleValue(series, channels.x, sample, t);
      const vy = sampleValue(series, channels.y, sample, t);
      const vz = sampleValue(series, channels.z, sample, t);
      const speed = Math.hypot(vx, vy, vz);
      if (!Number.isFinite(speed) || speed <= 0) continue;
      const direction: FlowVec3 = [vx / speed, vy / speed, vz / speed];

      const tangent = tangentAt(path.axis, local);
      // Worst-case radial extent of a straight arrow; with no tangent, treat
      // the arrow as purely radial so it is still capped.
      const sinTheta = tangent ? crossMagnitude(direction, tangent) : 1;

      // Length encodes speed (dual channel with colour); 20% floor keeps the
      // slowest sample readable, capped at 2.5x radius for a visible arrow.
      const speedNorm = speedMax > speedMin
        ? Math.min(1, Math.max(0, (speed - speedMin) / (speedMax - speedMin)))
        : 1;
      const desired = path.innerRadius * 2.5 * (0.2 + 0.8 * speedNorm);
      const cap = sinTheta > 1e-6 ? radialLimit / sinTheta : Number.POSITIVE_INFINITY;
      const halfLength = Math.min(desired, cap);
      if (!(halfLength > 0) || !Number.isFinite(halfLength)) continue;

      arrows.push({ sampleIndex: sample, pathId: path.id, position, direction, speed, halfLength });
    }
  }
  return arrows;
}

/** Maximum radial excursion of an arrow's tip from the pipe axis, metres. */
export function arrowRadialExtent(arrow: FlowArrow, axis: readonly FlowVec3[], localIndex: number): number {
  const tangent = tangentAt(axis, localIndex);
  if (!tangent) return arrow.halfLength;
  return arrow.halfLength * crossMagnitude(arrow.direction, tangent);
}
