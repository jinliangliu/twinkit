/**
 * The one place a rectangle changes coordinate system.
 *
 * Three spaces are in play and none of them agree:
 *
 * - a DOM card reports CSS pixels from the top-left of the viewport;
 * - the drawing buffer is device pixels, and the DOM is not the buffer
 *   (the buffer lags a resize by a frame);
 * - `viewport` / `scissorRect` are device pixels, but the origin depends on
 *   the backend: WebGL's is the bottom-left, WebGPU's is the top-left.
 *
 * luma passes the same numbers to both backends (`gl.scissor` on WebGL,
 * `handle.setScissorRect` on WebGPU) without flipping, so a single
 * unconditional y-flip is correct on exactly one of them. Every conversion
 * therefore goes through this module, and `yOriginFor` is the only place the
 * backend is consulted.
 */

import type { Rect } from './viewport-split.js';

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Where a backend's viewport rectangle measures y from. */
export type YOrigin = 'top-left' | 'bottom-left';

export type BackendKind = 'webgpu' | 'webgl2';

/**
 * Which origin the backend uses.
 *
 * WebGL: `gl.viewport` / `gl.scissor` measure from the bottom-left corner.
 * WebGPU: `setViewport` / `setScissorRect` measure from the top-left corner.
 */
export function yOriginFor(backend: BackendKind): YOrigin {
  return backend === 'webgl2' ? 'bottom-left' : 'top-left';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finite(value: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * A DOM card's box → canvas-local, top-left origin, device pixels.
 *
 * Rounding happens here, in device pixels: a fractional scissor is a validation
 * error on WebGPU and a different rounding on WebGL, which is how a DOM border
 * ends up one pixel off the pixels it frames.
 */
export function cardToDevice(
  card: Box,
  canvas: Box,
  dpr: number,
  buffer: { width: number; height: number },
): Rect {
  const scale = Math.max(0.1, finite(dpr, 1));
  const bufferWidth = Math.max(0, Math.floor(finite(buffer.width, 0)));
  const bufferHeight = Math.max(0, Math.floor(finite(buffer.height, 0)));

  // A card can be dragged half off the canvas. Both edges are clamped
  // independently, so the visible part keeps its true size instead of being
  // shifted back inside and pushing the far edge out.
  const rawX = Math.round((finite(card.left, 0) - finite(canvas.left, 0)) * scale);
  const rawY = Math.round((finite(card.top, 0) - finite(canvas.top, 0)) * scale);
  const rawWidth = Math.round(Math.abs(finite(card.width, 0)) * scale);
  const rawHeight = Math.round(Math.abs(finite(card.height, 0)) * scale);

  const left = clamp(rawX, 0, bufferWidth);
  const top = clamp(rawY, 0, bufferHeight);
  const right = clamp(rawX + rawWidth, 0, bufferWidth);
  const bottom = clamp(rawY + rawHeight, 0, bufferHeight);

  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Canvas-local device pixels → the rectangle the backend expects.
 *
 * Only `y` moves, and only on WebGL. Used for both `viewport` and
 * `scissorRect`: they must be the same rectangle or the pass writes outside the
 * window it is clipped to.
 */
export function toBackendRect(rect: Rect, bufferHeight: number, origin: YOrigin): Rect {
  const height = Math.max(0, finite(bufferHeight, 0));
  const x = Math.max(0, finite(rect.x, 0));
  const width = Math.max(0, finite(rect.width, 0));
  // A rectangle taller than the buffer is clipped to it, not allowed to run off
  // either edge: a scissor outside the attachment is a validation error.
  const top = clamp(finite(rect.y, 0), 0, height);
  const rectHeight = clamp(finite(rect.height, 0), 0, Math.max(0, height - top));
  if (origin === 'top-left') return { x, y: top, width, height: rectHeight };
  return {
    x,
    y: Math.max(0, height - (top + rectHeight)),
    width,
    height: rectHeight,
  };
}

/** Pure `viewport`/`scissorRect` tuple, in the order luma reads it. */
export function backendRectTuple(rect: Rect): [number, number, number, number] {
  return [rect.x, rect.y, rect.width, rect.height];
}
