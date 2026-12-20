/**
 * Flow replay overlay (P1 / L0).
 *
 * A read-only visual proxy for a simulation result, loaded from two sidecars
 * and never from a device: `flow-network.json` (topology, axis, scalar
 * channels) and `flow-series.bin` (time slices). The stage's material system
 * is untouched — tint belongs to part colours — so this is a screen-space
 * canvas over the axis, plus a native range timeline and a device readout.
 *
 * It is deliberately optional: with no `?flow=` URL nothing is constructed,
 * so the read-only viewer keeps its current behaviour and bundle path.
 */
import {
  channelRange,
  deviceReading,
  layoutFlowArrows,
  layoutParticles,
  parseFlowNetworkForDocument,
  parseFlowSeries,
  sampleRow,
  deviceSampleIndex,
  speedRange as computeSpeedRange,
  velocityChannels,
  type FlowNetwork,
  type FlowSeries,
  type VelocityChannels,
} from '@twinkit/protocol';
import type { Vec3 } from '@twinkit/protocol';

import type { ViewerScene } from './scene';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** Blue → cyan → green → yellow → red, matching the field tool's HSL ramp. */
function rampColor(value: number, min: number, max: number): string {
  const t = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0.5;
  return `hsl(${(240 * (1 - t)).toFixed(1)}, 85%, 55%)`;
}

/**
 * Speed arrows use a single-hue violet brightness ramp. Violet sits outside
 * the pressure rainbow's 240..0 hue span, so a colour on the pipe is never
 * ambiguous between the two quantities — and it does not collide with the
 * high-pressure (yellow→red) end of the band.
 */
function speedColor(value: number, min: number, max: number): string {
  const t = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0.5;
  return `hsl(275, 88%, ${(42 + 36 * t).toFixed(1)}%)`;
}

interface LoadedFlow {
  network: FlowNetwork;
  series: FlowSeries;
  pressureIndex: number;
  range: [number, number];
  velocity: VelocityChannels | undefined;
  speedRange: [number, number];
}

export interface FlowOverlayOptions {
  /** Definition version and node set the overlay binds to. */
  document: { version: string; nodeIds: ReadonlySet<string> };
  /** Base URL for the two sidecars, e.g. `?flow=/flow/demo`. */
  base: string;
  /** Called once after mount; the host wires it to camera/resize events. */
  onReady?: (redraw: () => void) => void;
}

/** Cap the exchange stream before allocating: 64 MB is well above any sane replay. */
const MAX_SIDECAR_BYTES = 64 * 1024 * 1024;

async function readCapped(response: Response): Promise<ArrayBuffer> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_SIDECAR_BYTES) {
    throw new Error('The replay files are too large. Export a smaller time range.');
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > MAX_SIDECAR_BYTES) {
    throw new Error('The replay files are too large. Export a smaller time range.');
  }
  return buffer;
}

/** Fetch and validate both sidecars. All failures surface with a reason. */
async function loadFlow(options: FlowOverlayOptions): Promise<LoadedFlow> {
  const url = new URL(`${options.base}/flow-network.json`, window.location.href);
  // Client-side fetch is not a server SSRF, but an arbitrary host can still
  // track the operator or serve an unbounded body. Only same-origin or HTTPS.
  if (url.protocol !== 'https:' && url.origin !== window.location.origin) {
    throw new Error('Only same-origin or HTTPS replay files can be loaded.');
  }
  const init = { signal: AbortSignal.timeout(15_000), credentials: 'omit' as const, redirect: 'error' as const };
  const response = await fetch(url.href, init);
  if (!response.ok) throw new Error(`flow-network.json returned HTTP ${response.status}.`);
  const network = parseFlowNetworkForDocument(JSON.parse(new TextDecoder().decode(await readCapped(response))), options.document);
  const binary = await fetch(new URL(`${options.base}/flow-series.bin`, window.location.href).href, init);
  if (!binary.ok) throw new Error(`flow-series.bin returned HTTP ${binary.status}.`);
  const series = parseFlowSeries(await readCapped(binary), network);
  const pressureIndex = network.channels.findIndex((channel) => channel.kind === 'pressure');
  if (pressureIndex < 0) throw new Error('The overlay declares no pressure channel.');
  const velocity = velocityChannels(network);
  return {
    network,
    series,
    pressureIndex,
    range: channelRange(series, pressureIndex),
    velocity,
    speedRange: velocity ? computeSpeedRange(network, series) : [0, 1],
  };
}

/**
 * Mount into an existing viewer stage. Returns a disposer so a scene rebuild
 * or a globe switch can remove every listener and DOM node the overlay owns.
 */
export async function mountFlowOverlay(
  stage: HTMLElement,
  scene: ViewerScene,
  options: FlowOverlayOptions,
): Promise<() => void> {
  const panel = el('div', 'flow-overlay');
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', 'Simulated flow replay');
  panel.hidden = true;
  const canvas = el('canvas', 'flow-overlay-canvas');
  const controls = el('div', 'flow-overlay-controls');
  const play = el('button', 'flow-overlay-play', '▶');
  play.type = 'button';
  play.title = 'Play or pause the replay';
  play.setAttribute('aria-label', 'Play replay');
  const timeline = el('input', 'flow-overlay-timeline');
  timeline.type = 'range';
  timeline.min = '0';
  timeline.max = '1000';
  timeline.step = '1';
  timeline.value = '0';
  timeline.setAttribute('aria-label', 'Replay time');
  timeline.setAttribute('aria-valuetext', '0 seconds');
  const timeLabel = el('span', 'flow-overlay-time', '—');
  const note = el('span', 'flow-overlay-note', 'Replay of simulation · not CFD, not measured');
  note.title = 'Values are interpolated from an offline simulation result; never use them for engineering decisions.';
  const legend = el('div', 'flow-overlay-legend');
  const legendTitle = el('span', 'flow-legend-title', 'Pressure');
  const legendMin = el('span', 'flow-legend-tick', '—');
  const swatch = el('span', 'flow-legend-swatch');
  const legendMax = el('span', 'flow-legend-tick', '—');
  legend.append(legendTitle, legendMin, swatch, legendMax);
  const speedLegend = el('div', 'flow-overlay-legend flow-speed-legend');
  speedLegend.hidden = true;
  const speedTitle = el('span', 'flow-legend-title', 'Speed · arrows');
  const speedMin = el('span', 'flow-legend-tick', '—');
  const speedSwatch = el('span', 'flow-legend-swatch');
  const speedMax = el('span', 'flow-legend-tick', '—');
  speedLegend.append(speedTitle, speedMin, speedSwatch, speedMax);
  const readings = el('div', 'flow-overlay-readings');
  const timelineBar = el('div', 'flow-overlay-timeline-bar');
  timelineBar.append(play, timeline, timeLabel);
  // The legend sits above the timeline, left-aligned: the orientation cube
  // owns the bottom-right corner and would clip the max tick there.
  const legendRow = el('div', 'flow-overlay-legend-row');
  legendRow.append(legend, speedLegend);
  controls.append(legendRow, timelineBar);
  const errorBox = el('div', 'flow-overlay-error');
  errorBox.hidden = true;
  const errorTitle = el('div', 'flow-overlay-error-title', 'Replay unavailable');
  const errorText = el('div', 'flow-overlay-error-text');
  const errorDetail = el('details', 'flow-overlay-error-detail');
  const errorSummary = el('summary', undefined, 'Technical detail');
  const errorCode = el('pre');
  errorDetail.append(errorSummary, errorCode);
  const errorActions = el('div', 'flow-overlay-error-actions');
  const retry = el('button', 'flow-overlay-retry', 'Retry');
  retry.type = 'button';
  const dismiss = el('button', 'flow-overlay-retry flow-overlay-error-dismiss', 'Dismiss');
  dismiss.type = 'button';
  dismiss.addEventListener('click', () => {
    errorBox.hidden = true;
    note.hidden = false;
    note.classList.remove('is-error');
    note.textContent = 'Replay of simulation · not CFD, not measured';
  });
  errorActions.append(retry, dismiss);
  errorBox.append(errorTitle, errorText, errorDetail, errorActions);
  panel.append(canvas, controls, readings, note, errorBox);
  stage.append(panel);

  let loaded: LoadedFlow | undefined;
  let playing = false;
  let raf = 0;
  let disposed = false;
  let lastFrame = 0;

  /**
   * Turn a transport/protocol error into a sentence an operator can act on.
   * The raw message stays available in a collapsed <details> for diagnostics;
   * showing "magic: Expected magic 'TKF1'" as the primary text fails the
   * "a broken replay is not a broken viewer" contract.
   */
  const explain = (error: unknown): { friendly: string; detail: string } => {
    const raw = error instanceof Error ? error.message : String(error);
    if (/HTTP 404/.test(raw)) {
      return {
        friendly: 'Replay data is not available at this address. Check the flow URL, or reload after the files are published.',
        detail: raw,
      };
    }
    if (/HTTP 4|HTTP 5/.test(raw)) {
      return { friendly: 'The replay service rejected the request. Retry, or check the flow URL.', detail: raw };
    }
    if (/magic|protocol contract|parse|JSON/i.test(raw)) {
      return {
        friendly: 'The replay files are malformed or from an incompatible export. Ask for a fresh replay export.',
        detail: raw,
      };
    }
    return { friendly: 'Replay could not be loaded. Retry, or check the flow URL.', detail: raw };
  };

  const fail = (error: unknown): void => {
    const { friendly, detail } = explain(error);
    note.textContent = 'Replay unavailable · see details';
    note.classList.add('is-error');
    errorText.textContent = friendly;
    errorCode.textContent = detail;
    errorBox.hidden = false;
    note.hidden = true; // the card carries the full message; no duplicate chip
    panel.hidden = false;
    play.disabled = true;
    timeline.disabled = true;
  };

  const draw = (t: number): void => {
    if (!loaded || disposed) return;
    const drawStart = performance.now();
    const { network, series, pressureIndex, range, velocity, speedRange } = loaded;
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) { fail(new Error('2D canvas is unavailable in this browser.')); return; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.lineCap = 'round';

    for (let pathIndex = 0; pathIndex < network.paths.length; pathIndex += 1) {
      const path = network.paths[pathIndex]!;
      const start = network.sampleOffsets[pathIndex]!;
      const end = network.sampleOffsets[pathIndex + 1]!;
      const projected: { x: number; y: number; value: number }[] = [];
      for (let sample = start; sample < end; sample += 1) {
        const point = path.axis[sample - start] as Vec3 | undefined;
        if (!point) continue;
        const screen = scene.projectPoint(point);
        if (!screen) continue;
        const row = sampleRow(series, sample, t);
        projected.push({ ...screen, value: row[pressureIndex]! });
      }
      for (let i = 1; i < projected.length; i += 1) {
        const a = projected[i - 1]!;
        const b = projected[i]!;
        ctx.strokeStyle = rampColor((a.value + b.value) / 2, range[0], range[1]);
        ctx.lineWidth = 12;
        ctx.globalAlpha = 0.75;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;

    // L1: arrows sit on the axis samples, point along the velocity vector and
    // encode speed by both length and colour. The layout already guarantees a
    // tip stays inside the pipe; here it is only projected to screen space.
    // Drawn before particles so a shaft never hides a marker's white core.
    const arrows = velocity ? layoutFlowArrows(network, series, t, { speedRange }) : [];
    panel.dataset.arrows = String(arrows.length);
    speedLegend.hidden = !velocity;
    if (arrows.length) {
      speedMin.textContent = `${speedRange[0].toFixed(1)} m/s`;
      speedMax.textContent = `${speedRange[1].toFixed(1)} m/s`;
      for (const arrow of arrows) {
        const from = scene.projectPoint(arrow.position as Vec3);
        if (!from) continue;
        const tip: Vec3 = [
          arrow.position[0] + arrow.direction[0] * arrow.halfLength,
          arrow.position[1] + arrow.direction[1] * arrow.halfLength,
          arrow.position[2] + arrow.direction[2] * arrow.halfLength,
        ];
        const to = scene.projectPoint(tip);
        if (!to) continue;
        const color = speedColor(arrow.speed, speedRange[0], speedRange[1]);
        const angle = Math.atan2(to.y - from.y, to.x - from.x);
        const head = 9;
        const wing = (sign: number): [number, number] => [
          to.x - head * Math.cos(angle + sign * 0.45),
          to.y - head * Math.sin(angle + sign * 0.45),
        ];
        const wingA = wing(-1);
        const wingB = wing(1);
        // Dark under-stroke keeps the arrow legible on top of the pressure band.
        ctx.globalAlpha = 0.95;
        ctx.strokeStyle = 'rgba(6, 10, 14, 0.88)';
        ctx.fillStyle = 'rgba(6, 10, 14, 0.88)';
        ctx.lineWidth = 5.5;
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(to.x, to.y);
        ctx.lineTo(wingA[0], wingA[1]);
        ctx.lineTo(wingB[0], wingB[1]);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(to.x, to.y);
        ctx.lineTo(wingA[0], wingA[1]);
        ctx.lineTo(wingB[0], wingB[1]);
        ctx.closePath();
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    // L2: particles ride the axis at a phase that is a pure function of t,
    // so scrubbing back lands them on exactly the same spots. Drawn last so
    // the white marker is never cut by a shaft or arrowhead.
    const particles = velocity ? layoutParticles(network, series, t) : [];
    panel.dataset.particles = String(particles.length);
    if (particles.length) {
      for (const particle of particles) {
        const point = scene.projectPoint(particle.position as Vec3);
        if (!point) continue;
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(point.x, point.y, 5.8, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(6, 10, 14, 0.94)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(point.x, point.y, 3.6, 0, Math.PI * 2);
        ctx.fillStyle = '#f4f9fa';
        ctx.fill();
      }
    }

    const tN = series.times[series.times.length - 1]!;
    timeLabel.textContent = `${t.toFixed(1)} s / ${tN.toFixed(1)} s`;
    timeline.setAttribute('aria-valuetext', `${t.toFixed(1)} seconds of ${tN.toFixed(1)}`);
    const pressureUnit = network.channels[pressureIndex]!.unit;
    legendMin.textContent = `${range[0].toFixed(0)} ${pressureUnit}`;
    legendMax.textContent = `${range[1].toFixed(0)} ${pressureUnit}`;
    // State what the ramp covers: a network may declare only one branch of a
    // larger skid, and an unlabelled partial overlay reads as a complete one.
    legendTitle.textContent = `Pressure · ${network.paths[0]?.id ?? 'run'}`;
    readings.replaceChildren();
    for (const device of network.devices) {
      const reading = deviceReading(network, series, device, t);
      const line = el('div', 'flow-reading');
      line.append(
        el('span', 'flow-reading-name', device.id),
        el('span', 'flow-reading-value', reading
          ? `${reading.value.toFixed(2)} ${reading.unit}`
          : 'no signal'),
      );
      // Anchor the reading to its sampled point on the pipe. A value floating
      // in a corner is not connected to the multi-colour ramp it describes.
      const sampleIndex = deviceSampleIndex(network, device);
      let anchor: { x: number; y: number } | undefined;
      if (sampleIndex >= 0) {
        for (let p = 0; p < network.paths.length; p += 1) {
          const from = network.sampleOffsets[p]!;
          const to = network.sampleOffsets[p + 1]!;
          if (sampleIndex >= from && sampleIndex < to) {
            anchor = scene.projectPoint(network.paths[p]!.axis[sampleIndex - from] as Vec3);
            break;
          }
        }
      }
      if (anchor) {
        // Keep the chip above the pipe corridor so it does not sit on a
        // particle marker or arrow at the same sample point.
        line.style.left = `${anchor.x + 12}px`;
        line.style.top = `${anchor.y - 40}px`;
        line.classList.add('is-anchored');
      }
      readings.append(line);
    }
    // Scrubbing to the end is as valid a terminal state as playing there;
    // offer the replay affordance in both, or the button reads as dead.
    const atEnd = Number(timeline.value) >= 1000;
    const glyph = playing ? '❚❚' : atEnd ? '↻' : '▶';
    if (play.textContent !== glyph) {
      play.textContent = glyph;
      const label = playing ? 'Pause replay' : atEnd ? 'Replay from start' : 'Play replay';
      play.setAttribute('aria-label', label);
      play.title = label;
    }
    panel.dataset.drawMs = (performance.now() - drawStart).toFixed(2);
  };

  const timeFor = (): number => {
    if (!loaded) return 0;
    const t0 = loaded.series.times[0]!;
    const tN = loaded.series.times[loaded.series.times.length - 1]!;
    return t0 + (Number(timeline.value) / 1000) * (tN - t0);
  };

  const tick = (now: number): void => {
    if (disposed || !playing) return;
    const dt = lastFrame ? (now - lastFrame) / 1000 : 0;
    lastFrame = now;
    let next = Number(timeline.value) + dt * 20;
    if (next >= 1000) {
      next = 1000;
      playing = false;
      play.textContent = '↻';
      play.setAttribute('aria-label', 'Replay from start');
      play.title = 'Replay from start';
    }
    timeline.value = String(Math.round(next));
    draw(timeFor());
    if (playing) raf = requestAnimationFrame(tick);
  };

  play.addEventListener('click', () => {
    if (!loaded) return;
    const replaying = Number(timeline.value) >= 1000;
    playing = replaying ? true : !playing;
    play.textContent = playing ? '❚❚' : '▶';
    play.setAttribute('aria-label', playing ? 'Pause replay' : 'Play replay');
    play.title = playing ? 'Pause replay' : 'Play replay';
    if (playing) {
      if (replaying) timeline.value = '0';
      lastFrame = 0;
      raf = requestAnimationFrame(tick);
    } else {
      cancelAnimationFrame(raf);
    }
  });
  timeline.addEventListener('input', () => draw(timeFor()));
  const resize = () => draw(timeFor());
  window.addEventListener('resize', resize);

  retry.addEventListener('click', () => window.location.reload());

  try {
    loaded = await loadFlow(options);
    panel.hidden = false;
    draw(timeFor());
    options.onReady?.(() => { if (!disposed && loaded) draw(timeFor()); });
  } catch (error) {
    fail(error);
  }

  return () => {
    disposed = true;
    playing = false;
    cancelAnimationFrame(raf);
    window.removeEventListener('resize', resize);
    panel.remove();
  };
}
