/**
 * Orientation cube.
 *
 * Replaces a row of seven view buttons with a diagram of the model's own
 * frame: click the face you want to look at. The cube is projected with the
 * same view matrix as the camera, so its orientation is always honest — a row
 * of text buttons cannot show which way "front" currently points.
 *
 * Only visible faces are painted, labelled when they face the viewer enough to
 * be readable, and the whole thing is one small control instead of nine.
 */
import { Matrix4 } from '@math.gl/core';

import type { StandardView } from './camera.js';

interface Face {
  view: StandardView;
  label: string;
  normal: [number, number, number];
  corners: [number, number, number][];
}

const HALF = 0.5;
const SCALE = 72;
const CENTER = 50;

const FACES: Face[] = [
  {
    view: 'front',
    label: 'FRONT',
    normal: [0, 0, 1],
    corners: [[-HALF, -HALF, HALF], [HALF, -HALF, HALF], [HALF, HALF, HALF], [-HALF, HALF, HALF]],
  },
  {
    view: 'back',
    label: 'BACK',
    normal: [0, 0, -1],
    corners: [[HALF, -HALF, -HALF], [-HALF, -HALF, -HALF], [-HALF, HALF, -HALF], [HALF, HALF, -HALF]],
  },
  {
    view: 'right',
    label: 'RIGHT',
    normal: [1, 0, 0],
    corners: [[HALF, -HALF, HALF], [HALF, -HALF, -HALF], [HALF, HALF, -HALF], [HALF, HALF, HALF]],
  },
  {
    view: 'left',
    label: 'LEFT',
    normal: [-1, 0, 0],
    corners: [[-HALF, -HALF, -HALF], [-HALF, -HALF, HALF], [-HALF, HALF, HALF], [-HALF, HALF, -HALF]],
  },
  {
    view: 'top',
    label: 'TOP',
    normal: [0, 1, 0],
    corners: [[-HALF, HALF, HALF], [HALF, HALF, HALF], [HALF, HALF, -HALF], [-HALF, HALF, -HALF]],
  },
  {
    view: 'bottom',
    label: 'BOTTOM',
    normal: [0, -1, 0],
    corners: [[-HALF, -HALF, -HALF], [HALF, -HALF, -HALF], [HALF, -HALF, HALF], [-HALF, -HALF, HALF]],
  },
];

const SVG = 'http://www.w3.org/2000/svg';

export interface ViewCubeOptions {
  onView(view: StandardView): void;
  onIso(): void;
  onFit(): void;
}

export class ViewCube {
  readonly element: HTMLDivElement;

  private readonly svg: SVGSVGElement;
  private readonly options: ViewCubeOptions;
  private lastYaw = Number.NaN;
  private lastPitch = Number.NaN;

  constructor(options: ViewCubeOptions) {
    this.options = options;
    this.element = document.createElement('div');
    this.element.className = 'view-cube';

    this.svg = document.createElementNS(SVG, 'svg') as SVGSVGElement;
    this.svg.setAttribute('viewBox', '0 0 100 100');
    this.svg.setAttribute('class', 'view-cube-svg');
    this.svg.setAttribute('role', 'group');
    this.svg.setAttribute('aria-label', 'Orientation: click a face to look at it');

    const iso = document.createElement('button');
    iso.type = 'button';
    iso.className = 'view-cube-action';
    iso.title = 'Isometric view (1)';
    iso.setAttribute('aria-label', 'Isometric view');
    iso.innerHTML =
      '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2.5 17 6.5v7L10 17.5 3 13.5v-7z M3 6.5 10 10.5l7-4 M10 10.5v7" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    iso.addEventListener('click', () => this.options.onIso());

    const fit = document.createElement('button');
    fit.type = 'button';
    fit.className = 'view-cube-action';
    fit.title = 'Fit every part (Home)';
    fit.setAttribute('aria-label', 'Fit every part');
    fit.innerHTML =
      '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 7V3h4M13 3h4v4M17 13v4h-4M7 17H3v-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
    fit.addEventListener('click', () => this.options.onFit());

    const actions = document.createElement('div');
    actions.className = 'view-cube-actions';
    actions.append(iso, fit);

    this.element.append(this.svg, actions);
    this.update(45, 35.264);
  }

  /** Redraw if the camera actually moved; called every frame by the viewport. */
  update(yaw: number, pitch: number): void {
    if (Math.abs(yaw - this.lastYaw) < 0.25 && Math.abs(pitch - this.lastPitch) < 0.25) return;
    this.lastYaw = yaw;
    this.lastPitch = pitch;

    const yawRad = (yaw * Math.PI) / 180;
    const pitchRad = (pitch * Math.PI) / 180;
    const eye: [number, number, number] = [
      Math.sin(yawRad) * Math.cos(pitchRad),
      Math.sin(pitchRad),
      Math.cos(yawRad) * Math.cos(pitchRad),
    ];
    const view = new Matrix4().lookAt({ eye, center: [0, 0, 0], up: [0, 1, 0] });

    this.svg.replaceChildren();

    const visible = FACES.map((face) => {
      const normal = view.transformAsVector(face.normal) as [number, number, number];
      const corners = face.corners.map((corner) => view.transformAsPoint(corner) as [number, number, number]);
      const depth = corners.reduce((sum, corner) => sum + corner[2], 0) / corners.length;
      return { face, normal, corners, depth };
    })
      .filter((item) => item.normal[2] > 0.02)
      .sort((a, b) => a.depth - b.depth); // far faces first, though a cube's visible set does not overlap

    for (const { face, normal, corners } of visible) {
      const group = document.createElementNS(SVG, 'g');
      group.setAttribute('class', `view-cube-face is-${face.view}`);
      group.setAttribute('role', 'button');
      group.setAttribute('tabindex', '0');
      group.setAttribute('aria-label', `${face.label.toLowerCase()} view`);

      const polygon = document.createElementNS(SVG, 'polygon');
      polygon.setAttribute(
        'points',
        corners
          .map((corner) => `${CENTER + corner[0] * SCALE},${CENTER - corner[1] * SCALE}`)
          .join(' '),
      );
      group.append(polygon);

      // Edge-on faces are clickable but their label would be unreadable.
      if (normal[2] > 0.35) {
        const cx = CENTER + (corners.reduce((sum, corner) => sum + corner[0], 0) / corners.length) * SCALE;
        const cy = CENTER - (corners.reduce((sum, corner) => sum + corner[1], 0) / corners.length) * SCALE;
        const text = document.createElementNS(SVG, 'text');
        text.setAttribute('x', cx.toFixed(1));
        text.setAttribute('y', cy.toFixed(1));
        text.setAttribute('class', 'view-cube-label');
        text.textContent = face.label;
        group.append(text);
      }

      const activate = (): void => this.options.onView(face.view);
      group.addEventListener('click', activate);
      group.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          activate();
        }
      });
      this.svg.append(group);
    }
  }
}
