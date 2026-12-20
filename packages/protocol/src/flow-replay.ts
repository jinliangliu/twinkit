/**
 * Deterministic replay sampling for flow overlays.
 *
 * Rendering is a separate concern: this module answers only "what is the
 * value at time t?", from a parsed network + parsed series. It is DOM-free,
 * GPU-free and clock-free — the caller supplies `t`, so scrubbing backwards
 * is exact and a replay never depends on frame timing.
 *
 * Two rules matter for correctness:
 * - frame lookup is a binary search over monotonic `tSeconds`, O(log n);
 * - between frames the value is a linear interpolation of the *same* float
 *   columns, never an extrapolation outside [t0, tN].
 */
import type { FlowDevice, FlowNetwork, FlowSeries } from './flow.js';

/** One sample's values at a frame, in `network.channels` column order. */
export type ChannelRow = readonly number[];

export interface FlowReading {
  channel: string;
  unit: string;
  value: number;
}

/** Locate the frame pair bracketing `t`. `left === right` at an exact frame. */
export function frameIndexAt(times: Float32Array, t: number): { left: number; right: number; mix: number } {
  if (times.length === 0) throw new RangeError('Flow series has no frames.');
  if (!Number.isFinite(t)) throw new RangeError('Replay time must be finite.');
  if (t <= times[0]!) return { left: 0, right: 0, mix: 0 };
  const last = times.length - 1;
  if (t >= times[last]!) return { left: last, right: last, mix: 0 };

  let low = 0;
  let high = last;
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (times[mid]! <= t) low = mid;
    else high = mid;
  }
  return { left: low, right: high, mix: (t - times[low]!) / (times[high]! - times[low]!) };
}

/** Value of one column at one sample, interpolated between the bracketing frames. */
export function sampleValue(series: FlowSeries, channelIndex: number, sampleIndex: number, t: number): number {
  const { sampleCount } = series.header;
  const { left, right, mix } = frameIndexAt(series.times, t);
  const stride = sampleCount * series.header.channelCount;
  const a = series.values[left * stride + sampleIndex * series.header.channelCount + channelIndex]!;
  if (left === right) return a;
  const b = series.values[right * stride + sampleIndex * series.header.channelCount + channelIndex]!;
  return a + (b - a) * mix;
}

/** All channel values at one sample; the unit of work for the colour ramp. */
export function sampleRow(series: FlowSeries, sampleIndex: number, t: number): number[] {
  const columns = series.header.channelCount;
  const row: number[] = new Array(columns);
  for (let channel = 0; channel < columns; channel += 1) {
    row[channel] = sampleValue(series, channel, sampleIndex, t);
  }
  return row;
}

/**
 * Resolve which axis sample a device reads at. The device binds to a node;
 * the first path that contains that node supplies its position in the path,
 * and the axis sample nearest the node's occurrence is chosen. This keeps the
 * reading independent of render state.
 */
export function deviceSampleIndex(network: FlowNetwork, device: FlowDevice): number {
  for (let pathIndex = 0; pathIndex < network.paths.length; pathIndex += 1) {
    const path = network.paths[pathIndex]!;
    const nodeAt = path.nodeIds.indexOf(device.nodeId);
    if (nodeAt < 0) continue;
    const start = network.sampleOffsets[pathIndex]!;
    const end = network.sampleOffsets[pathIndex + 1]!;
    const count = end - start;
    if (count <= 0) continue;
    // The node sits at nodeAt/(nodeIds.length-1) of the path; map that ratio
    // onto the axis samples, clamped to the segment.
    const ratio = path.nodeIds.length > 1 ? nodeAt / (path.nodeIds.length - 1) : 0;
    const local = Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
    return start + local;
  }
  return -1;
}

/** Scalar reading of a device at time t, or undefined if it cannot be resolved. */
export function deviceReading(network: FlowNetwork, series: FlowSeries, device: FlowDevice, t: number): FlowReading | undefined {
  const channelIndex = network.channels.findIndex((channel) => channel.name === device.channel);
  if (channelIndex < 0) return undefined;
  const sampleIndex = deviceSampleIndex(network, device);
  if (sampleIndex < 0) return undefined;
  return {
    channel: device.channel,
    unit: device.unit ?? network.channels[channelIndex]!.unit,
    value: sampleValue(series, channelIndex, sampleIndex, t),
  };
}

/** Min/max over every frame of one channel, for a stable colour scale. */
export function channelRange(series: FlowSeries, channelIndex: number): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  const { sampleCount, channelCount, frameCount } = series.header;
  const stride = sampleCount * channelCount;
  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let sample = 0; sample < sampleCount; sample += 1) {
      const value = series.values[frame * stride + sample * channelCount + channelIndex]!;
      if (value < min) min = value;
      if (value > max) max = value;
    }
  }
  return min === Infinity ? [0, 1] : [min, max];
}
