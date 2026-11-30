/**
 * Local twin controls.
 *
 * The twin service owns what the scene *is*; this panel owns what the operator
 * is trying right now. It has two mutually exclusive sources of poses:
 *
 * - live: pose frames arrive over SSE from the twin and are rendered verbatim;
 * - local: a slider or an action clip drives the joints in the browser.
 *
 * Taking local control does not send anything to the twin, a PLC or a gateway.
 * It is a preview, the same way Studio's Preview slider is a preview. "Follow
 * live" hands the scene back to the twin. This split is the one thing the BLE
 * console reference makes obvious: a target slider and a telemetry frame are
 * two different truths, and the UI must say which one is on screen.
 */
import {
  buildSceneGraph,
  findJointConstraint,
  poseJointWithConstraint,
  sampleMotionClip,
  type SceneNode,
} from '@twinkit/core';
import type { AssemblyDefinition, Constraint, MotionClip } from '@twinkit/protocol';

import type { TwinState } from './scene-sync';

export interface PoseUpdate {
  nodeId: string;
  localMatrix?: number[];
}

export interface TwinControlsOptions {
  mount: HTMLElement;
  onPose: (joints: readonly PoseUpdate[]) => void;
  /** Twin's /control route. The credential for the real backend stays server-side. */
  controlUrl: string;
  /** Twin's shared motion transport; preview only, no device commands. */
  motionUrl: string;
  /** Paint the part a slider belongs to, so the control has a visible target. */
  onHighlight?: (nodeId: string | undefined) => void;
}

type SendState = { kind: 'idle' | 'sending' | 'accepted' | 'rejected' | 'error'; detail?: string };

interface JointControl {
  node: SceneNode;
  constraint: Constraint;
  min: number;
  max: number;
  unit: string;
  value: number;
  slider: HTMLInputElement;
  readout: HTMLElement;
  send: HTMLButtonElement;
  ack: HTMLElement;
  row: HTMLElement;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(label: string, title: string): HTMLButtonElement {
  const element = el('button', 'twin-btn', label);
  element.type = 'button';
  element.title = title;
  return element;
}

/** A short shape, not a glyph font: the transport has to read at 12px. */
function icon(path: string, title: string): HTMLButtonElement {
  const element = button('', title);
  element.classList.add('twin-icon');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  shape.setAttribute('d', path);
  shape.setAttribute('fill', 'currentColor');
  svg.append(shape);
  element.append(svg);
  return element;
}

const PLAY = 'M5 3l8 5-8 5z';
const PAUSE = 'M4.5 3h2.6v10H4.5zM8.9 3h2.6v10H8.9z';
const REWIND = 'M4 3h1.8v10H4zM13 3.3 7.2 8l5.8 4.7z';

/** randomUUID is secure-context only; plain HTTP viewer IPs still need a nonce. */
function freshNonce(): string {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export class TwinControls {
  private readonly panel: HTMLElement;
  private readonly body: HTMLElement;
  private readonly status: HTMLElement;
  private readonly clipRow: HTMLElement;
  private readonly playButton: HTMLButtonElement;
  private readonly rewindButton: HTMLButtonElement;
  private readonly timeSlider: HTMLInputElement;
  private readonly timeText: HTMLElement;
  private readonly durationText: HTMLElement;
  private readonly list: HTMLElement;
  private readonly liveButton: HTMLButtonElement;
  private readonly note: HTMLElement;
  private readonly onPose: (joints: readonly PoseUpdate[]) => void;
  private readonly onHighlight?: (nodeId: string | undefined) => void;
  private readonly controlUrl: string;
  private readonly motionUrl: string;
  private readonly syncButton: HTMLButtonElement;

  private twinMotion: TwinState['motion'];
  private controlEnabled = false;
  private allowedNodes = new Set<string>();
  private joints: JointControl[] = [];
  private scene: SceneNode[] = [];
  private motion: MotionClip | undefined;
  private lastTwin: TwinState | undefined;
  private readonly values = new Map<string, number>();
  private local = false;
  private playing = false;
  private elapsed = 0;
  private lastStamp = 0;
  private frame = 0;
  private collapsed = false;

  constructor(options: TwinControlsOptions) {
    this.onPose = options.onPose;
    this.onHighlight = options.onHighlight;
    this.controlUrl = options.controlUrl;
    this.motionUrl = options.motionUrl;

    const header = el('div', 'twin-head');
    const title = el('span', 'twin-title', 'Twin controls');
    const fold = button('−', 'Collapse or expand this panel');
    fold.classList.add('twin-fold');
    header.append(title, fold);

    this.status = el('p', 'twin-status', 'Waiting for a scene');
    this.clipRow = el('div', 'twin-clip');
    this.rewindButton = icon(REWIND, 'Back to the start of the action');
    this.playButton = icon(PLAY, 'Play the published action');
    this.timeText = el('span', 'twin-time', '0.00 s');
    this.timeSlider = el('input', 'twin-scrub');
    this.timeSlider.type = 'range';
    this.timeSlider.min = '0';
    this.timeSlider.max = '0';
    this.timeSlider.step = '0.01';
    this.timeSlider.value = '0';
    this.timeSlider.setAttribute('aria-label', 'Action time');
    this.durationText = el('span', 'twin-duration', '');
    this.syncButton = button('Play for all', 'Start or pause the clip on the twin so every viewer sees the same pose');
    this.syncButton.classList.add('twin-sync');
    this.clipRow.append(
      this.rewindButton, this.playButton, this.timeText, this.timeSlider,
      this.durationText, this.syncButton,
    );

    this.list = el('div', 'twin-joints');
    this.liveButton = button('Return to live telemetry', 'Give the scene back to the twin telemetry stream');
    this.liveButton.classList.add('twin-live');
    this.note = el('p', 'twin-note');

    this.body = el('div', 'twin-body');
    this.body.append(this.clipRow, this.list, this.liveButton, this.note);
    this.panel = el('div', 'twin-controls');
    this.panel.append(header, this.status, this.body);
    this.panel.hidden = true;
    options.mount.append(this.panel);

    fold.addEventListener('click', () => {
      this.collapsed = !this.collapsed;
      this.panel.dataset.collapsed = String(this.collapsed);
      fold.textContent = this.collapsed ? '+' : '−';
      fold.title = this.collapsed ? 'Expand this panel' : 'Collapse this panel';
    });
    this.playButton.addEventListener('click', () => (this.playing ? this.pause() : this.play()));
    this.rewindButton.addEventListener('click', () => this.rewind());
    this.timeSlider.addEventListener('input', () => this.seek(Number(this.timeSlider.value)));
    this.syncButton.addEventListener('click', () => void this.toggleTwinMotion());
    this.liveButton.addEventListener('click', () => this.followLive());
  }

  /** Rebuild the controls for a newly committed scene. */
  setDefinition(definition: AssemblyDefinition, control?: TwinState['control']): void {
    this.pause();
    this.controlEnabled = control?.enabled === true;
    this.allowedNodes = new Set(control?.nodes ?? []);
    this.scene = buildSceneGraph(definition);
    this.motion = definition.motion?.tracks.some((track) => track.keys.length > 0)
      ? definition.motion
      : undefined;
    this.lastTwin = undefined;
    this.twinMotion = undefined;
    this.local = false;
    this.values.clear();
    this.elapsed = 0;
    this.clear(this.list);

    this.joints = [];
    for (const node of this.scene) {
      const constraint = findJointConstraint(node);
      if (!constraint) continue;
      const prismatic = constraint.type === 'prismatic';
      const [min, max] = constraint.limits ?? (prismatic ? [0, 0.1] : [0, 90]);
      const control = this.jointControl(node, constraint, min, max, prismatic);
      this.joints.push(control);
      this.list.append(control.row);
    }

    const hasClip = Boolean(this.motion);
    this.clipRow.hidden = !hasClip;
    this.timeSlider.max = String(this.motion?.duration ?? 0);
    this.durationText.textContent = this.motion ? `/ ${this.motion.duration.toFixed(2)} s` : '';
    this.panel.hidden = this.joints.length === 0 && !hasClip;
    this.list.hidden = this.joints.length === 0;
    this.updateUi();
  }

  private jointControl(
    node: SceneNode,
    constraint: Constraint,
    min: number,
    max: number,
    prismatic: boolean,
  ): JointControl {
    const unit = prismatic ? 'mm' : '°';
    const row = el('div', 'twin-joint');
    const head = el('div', 'twin-joint-head');
    const readout = el('span', 'twin-value');
    const send = button('Send', `Send ${node.id} as a control request to the business backend`);
    send.classList.add('twin-send');
    head.append(el('span', 'twin-joint-id', node.id), readout, send);
    const slider = el('input', 'twin-joint-slider');
    slider.type = 'range';
    slider.min = String(min);
    slider.max = String(max);
    slider.step = prismatic ? '0.001' : '0.5';
    slider.value = String(min);
    const ack = el('span', 'twin-ack', '—');
    row.append(head, slider, ack);

    const control: JointControl = {
      node, constraint, min, max, unit, value: min, slider, readout, send, ack, row,
    };
    this.format(control, min);
    slider.addEventListener('input', () => {
      const value = Number(slider.value);
      this.takeLocal();
      control.value = value;
      this.values.set(node.id, value);
      this.format(control, value);
      this.applyLocal();
      if (control.ack.dataset.kind === 'accepted') this.setAck(control, { kind: 'idle' });
    });
    send.addEventListener('click', () => void this.sendControl(control));
    slider.addEventListener('focus', () => this.onHighlight?.(node.id));
    slider.addEventListener('blur', () => this.onHighlight?.(undefined));
    slider.addEventListener('mouseenter', () => this.onHighlight?.(node.id));
    slider.addEventListener('mouseleave', () => this.onHighlight?.(undefined));
    return control;
  }

  private setAck(control: JointControl, state: SendState): void {
    control.ack.dataset.kind = state.kind;
    const value = this.valueText(control, control.value);
    // The row already names the joint. The receipt only has to say what was
    // sent, what happened, and — for a refusal — why, without being clipped by
    // a 292px panel.
    control.ack.textContent = state.kind === 'idle'
      ? '—'
      : state.kind === 'sending'
        ? `sending · ${value}`
        : state.kind === 'accepted'
          ? `accepted · ${value}`
          : state.kind === 'rejected'
            ? `refused · ${value} · ${state.detail === 'node_not_allowed' ? 'node not authorized' : state.detail ?? 'refused'}`
            : `failed · ${value} · ${state.detail ?? 'no response'}`;
    control.ack.title = state.kind === 'rejected' && state.detail === 'node_not_allowed'
      ? `${control.node.id}: the business backend does not allow control of this node.`
      : control.ack.textContent;
    control.readout.dataset.ack = state.kind;
    control.send.dataset.ack = state.kind;
  }

  /** Send the pose as an intent, not as a command to equipment. */
  private async sendControl(control: JointControl): Promise<void> {
    if (!this.controlEnabled) return;
    const payload = {
      type: 'control.request',
      nodeId: control.node.id,
      command: control.constraint.type === 'prismatic' ? 'setPosition' : 'setAngle',
      value: control.value,
      nonce: freshNonce(),
    };
    this.setAck(control, { kind: 'sending' });
    control.send.dataset.busy = 'true';
    this.updateUi();
    try {
      const response = await fetch(this.controlUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await response.json() as {
        accepted?: boolean;
        ack?: { accepted?: boolean; reason?: string; nonce?: string };
        error?: { message?: string };
      };
      if (!response.ok) {
        this.setAck(control, { kind: 'error', detail: body.error?.message ?? `HTTP ${response.status}` });
        return;
      }
      if (body.ack?.nonce !== payload.nonce || typeof body.accepted !== 'boolean') {
        this.setAck(control, { kind: 'error', detail: 'invalid receipt' });
        return;
      }
      this.setAck(control, body.accepted
        ? { kind: 'accepted' }
        : { kind: 'rejected', detail: body.ack.reason ?? 'refused' });
    } catch (error) {
      this.setAck(control, { kind: 'error', detail: String((error as Error).message ?? error) });
    } finally {
      delete control.send.dataset.busy;
      this.updateUi();
    }
  }

  private valueText(control: JointControl, value: number): string {
    return control.unit === 'mm'
      ? `${(value * 1000).toFixed(0)} mm`
      : `${value.toFixed(1)}°`;
  }

  private format(control: JointControl, value: number): void {
    control.readout.textContent = this.valueText(control, value);
    const span = control.max - control.min;
    const pct = span > 0 ? ((value - control.min) / span) * 100 : 0;
    control.slider.style.setProperty('--pct', `${Math.min(100, Math.max(0, pct))}%`);
  }

  /** Start or stop the clip on the twin, so every viewer follows one playhead. */
  private async toggleTwinMotion(): Promise<void> {
    const action = this.twinMotion?.playing ? 'pause' : 'play';
    if (this.local) this.followLive();
    this.syncButton.disabled = true;
    try {
      const response = await fetch(this.motionUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const body = await response.json() as {
        motion?: TwinState['motion'];
        error?: { message?: string };
      };
      if (!response.ok) throw new Error(body.error?.message ?? `HTTP ${response.status}`);
      this.twinMotion = body.motion;
      this.updateUi();
    } catch (error) {
      this.syncButton.title = String((error as Error).message ?? error);
    } finally {
      this.syncButton.disabled = false;
    }
  }

  /** Receive a twin frame. Local previews ignore it until the operator gives it back. */
  receive(pose: TwinState): void {
    this.lastTwin = pose;
    this.twinMotion = pose.motion;
    if (!this.local) {
      this.onPose(pose.joints);
      this.syncFromTwin(pose);
    }
    this.updateUi();
  }

  /** A live slider must read the same value the twin reports, not the last local guess. */
  private syncFromTwin(pose: TwinState): void {
    for (const control of this.joints) {
      const live = pose.joints.find((joint) => joint.nodeId === control.node.id)?.jointValue;
      if (live === undefined) continue;
      const value = Math.min(control.max, Math.max(control.min, live));
      control.value = value;
      control.slider.value = String(value);
      this.format(control, value);
      this.setAck(control, { kind: 'idle' });
    }
  }

  private takeLocal(): void {
    if (this.playing) this.pause();
    this.local = true;
    this.updateUi();
  }

  private applyLocal(): void {
    const updates: PoseUpdate[] = [];
    for (const control of this.joints) {
      const value = this.values.get(control.node.id) ?? control.min;
      const pose = poseJointWithConstraint(
        control.node,
        { position: control.node.position, rotation: control.node.rotation },
        control.constraint,
        value,
      );
      updates.push({ nodeId: control.node.id, localMatrix: pose.localMatrix });
    }
    this.onPose(updates);
  }

  private play(): void {
    if (!this.motion) return;
    if (this.elapsed >= this.motion.duration - 1e-4) this.elapsed = 0;
    this.local = true;
    this.playing = true;
    // Keep the receipt for audit, but label it as history: the action that is
    // now playing is a different activity from the earlier send.
    for (const joint of this.joints) {
      const text = joint.ack.textContent ?? '';
      if (text && text !== '—' && !text.startsWith('previous · ')) {
        joint.ack.textContent = `previous · ${text}`;
      }
    }
    this.lastStamp = performance.now();
    this.updateUi();
    this.frame = requestAnimationFrame(this.tick);
  }

  private readonly tick = (stamp: number): void => {
    if (!this.playing || !this.motion) return;
    const delta = Math.min(0.1, Math.max(0, (stamp - this.lastStamp) / 1000));
    this.lastStamp = stamp;
    this.elapsed += delta;
    const frame = sampleMotionClip(this.motion, this.elapsed);
    for (const [nodeId, value] of Object.entries(frame.values)) this.values.set(nodeId, value);
    for (const control of this.joints) {
      const value = this.values.get(control.node.id);
      if (value === undefined) continue;
      control.value = value;
      control.slider.value = String(value);
      this.format(control, value);
    }
    this.timeSlider.value = String(frame.time);
    this.timeText.textContent = `${frame.time.toFixed(2)} s`;
    this.updateStatus();
    this.applyLocal();
    if (frame.finished && (this.motion.loop ?? 'once') === 'once') {
      this.playing = false;
      this.updateUi();
      return;
    }
    this.frame = requestAnimationFrame(this.tick);
  };

  private pause(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.playing = false;
    this.updateUi();
  }

  private rewind(): void {
    if (!this.motion) return;
    this.pause();
    this.local = true;
    this.elapsed = 0;
    this.timeSlider.value = '0';
    this.timeText.textContent = '0.00 s';
    this.applyLocal();
    this.updateUi();
  }

  private seek(seconds: number): void {
    if (!this.motion) return;
    this.pause();
    this.local = true;
    this.elapsed = Math.min(this.motion.duration, Math.max(0, seconds));
    this.timeText.textContent = `${this.elapsed.toFixed(2)} s`;
    const frame = sampleMotionClip(this.motion, this.elapsed);
    for (const [nodeId, value] of Object.entries(frame.values)) this.values.set(nodeId, value);
    for (const control of this.joints) {
      const value = this.values.get(control.node.id);
      if (value === undefined) continue;
      control.value = value;
      control.slider.value = String(value);
      this.format(control, value);
    }
    this.applyLocal();
    this.updateUi();
  }

  private followLive(): void {
    this.pause();
    this.local = false;
    this.values.clear();
    this.elapsed = 0;
    this.timeSlider.value = '0';
    this.timeText.textContent = '0.00 s';
    for (const control of this.joints) {
      control.value = control.min;
      control.slider.value = String(control.min);
      this.format(control, control.min);
    }
    if (this.lastTwin) {
      this.onPose(this.lastTwin.joints);
      this.syncFromTwin(this.lastTwin);
    }
    this.updateUi();
  }

  private updateUi(): void {
    const clip = this.motion;
    this.playButton.replaceChildren();
    const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    shape.setAttribute('d', this.playing ? PAUSE : PLAY);
    shape.setAttribute('fill', 'currentColor');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    svg.append(shape);
    this.playButton.append(svg);
    this.playButton.title = this.playing ? 'Pause the action' : 'Play the published action';
    this.playButton.dataset.playing = String(this.playing);
    this.rewindButton.disabled = !clip;
    this.playButton.disabled = !clip;
    this.timeSlider.disabled = !clip;
    this.syncButton.hidden = !this.twinMotion?.enabled;
    this.syncButton.textContent = this.twinMotion?.playing ? 'Pause all' : 'Play for all';
    this.syncButton.title = this.twinMotion?.overridden
      ? 'Twin playback is held while live telemetry is fresh'
      : 'Use the twin playhead so every viewer sees the same pose';
    this.liveButton.disabled = !this.local;
    this.liveButton.hidden = !this.local;
    this.panel.dataset.source = this.local ? 'local' : 'live';
    this.panel.dataset.playing = String(this.playing);
    for (const joint of this.joints) {
      const allowed = this.controlEnabled &&
        (this.allowedNodes.size === 0 || this.allowedNodes.has(joint.node.id));
      joint.send.hidden = !allowed;
      joint.send.disabled = allowed ? joint.send.dataset.busy === 'true' : true;
      joint.send.title = allowed
        ? `Send ${joint.node.id} as a control request to the business backend`
        : this.controlEnabled
          ? 'This node is not on the control allow-list'
          : 'This twin has no control backend configured';
    }
    this.note.textContent = this.controlEnabled
      ? 'Sliders preview locally. Send forwards a control intent; the business backend decides whether the device may move.'
      : 'Local preview only. This twin has no control backend; nothing is sent to equipment.';

    this.updateStatus();
  }

  /** Once an intent has been sent, the panel must stop saying "nothing sent". */
  private localStatus(): string {
    const kinds = this.joints.map((joint) => joint.ack.dataset.kind);
    if (kinds.includes('sending')) return 'Local preview · intent sending';
    if (kinds.includes('accepted')) return 'Local preview · intent accepted';
    if (kinds.includes('rejected') || kinds.includes('error')) return 'Local preview · intent refused';
    return 'Local preview · nothing sent';
  }

  /** One sentence, one vocabulary: what is driving the model right now. */
  private updateStatus(): void {
    const clip = this.motion;
    if (this.local) {
      this.status.textContent = this.playing
        ? 'Local preview · playing action'
        : this.localStatus();
      return;
    }
    const shared = this.twinMotion;
    if (shared?.playing) {
      this.status.textContent = `Twin action · ${shared.time.toFixed(2)} / ${shared.duration.toFixed(2)} s` +
        (shared.overridden ? ' · telemetry hold' : '');
      return;
    }
    // Never claim "live" for an idle stream: the BLE console gets this right
    // by deriving button state from telemetry, and a stale twin is no
    // different — the last pose is held, not a fresh one.
    const freshness = this.lastTwin?.telemetryStatus;
    const liveText = freshness === 'fresh'
      ? 'Live telemetry · sliders follow the twin'
      : freshness === 'stale'
        ? 'Telemetry stale · last pose held'
        : freshness === 'idle'
          ? 'No telemetry yet · authored pose'
          : 'Waiting for a twin pose';
    this.status.textContent = clip ? `${liveText} · action ready` : liveText;
  }

  private clear(node: HTMLElement): void {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  /** Small state snapshot for diagnostics and browser checks. */
  snapshot(): {
    source: 'live' | 'local';
    playing: boolean;
    time: number;
    joints: number;
    clip: boolean;
    controlEnabled: boolean;
    acks: Record<string, string>;
    twinMotion?: TwinState['motion'];
  } {
    const acks: Record<string, string> = {};
    for (const joint of this.joints) acks[joint.node.id] = joint.ack.dataset.kind ?? 'idle';
    return {
      source: this.local ? 'local' : 'live',
      playing: this.playing,
      time: this.elapsed,
      joints: this.joints.length,
      clip: Boolean(this.motion),
      controlEnabled: this.controlEnabled,
      acks,
      ...(this.twinMotion ? { twinMotion: this.twinMotion } : {}),
    };
  }
}
