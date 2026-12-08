/**
 * Where the sub view sits.
 *
 * The same rectangle has to be agreed on by three consumers that do not share
 * units: the DOM frame and pointer hit-testing work in CSS pixels, the GPU
 * viewport and scissor work in device pixels with the origin at the *bottom*
 * left. Doing that conversion at each call site is how a sub view ends up half
 * a screen off on a Retina display, so it happens here, once, in pure
 * functions a test can call without a GPU.
 *
 * The main view keeps the whole canvas: the sub view is an overlay window, not
 * a split pane. That also means enabling it never re-frames the main camera.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SubViewSide = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';

export interface SplitOptions {
  /** Drawing buffer size, in device pixels. */
  width: number;
  height: number;
  /** Device pixels per CSS pixel. Non-finite or ≤ 0 falls back to 1. */
  dpr?: number;
  /** Preferred width in CSS pixels. Clamped; see `SUB_VIEW_LIMITS`. */
  widthPx?: number;
  /** Distance from the canvas edge, in CSS pixels. */
  insetPx?: number;
  /** Width over height. 4:3 reads as a window rather than a strip. */
  aspect?: number;
  side?: SubViewSide;
}

export interface SplitLayout {
  /** The main view: always the full canvas. */
  main: Rect;
  /** The sub view in device pixels, ready for viewport/scissor. */
  sub: Rect;
  /** The same rectangle in CSS pixels, for the DOM frame and hit-testing. */
  subCss: Rect;
  dpr: number;
  /**
   * False when the canvas cannot hold both views without the sub view eating
   * the main one. Callers must not draw or offer the sub view then.
   */
  fits: boolean;
}

/** The knobs, in one place, so the shell and the stage cannot drift apart. */
export const SUB_VIEW_LIMITS = {
  /**
   * A window can shrink to this and still show a part; below it the frame is
   * not worth the pixels. Compact windows matter because a hidden window with
   * no way back reads as a broken switch.
   */
  minWidthPx: 160,
  maxWidthPx: 560,
  /** The sub view may never take more than this share of the canvas width. */
  maxWidthShare: 0.45,
  /** Space the main view keeps beside the sub view, in CSS pixels, if it can. */
  minMainPx: 260,
  /** Below this the canvas cannot hold two views at all: show the strip. */
  minCanvasPx: { width: 200, height: 160 },
  defaultWidthPx: 320,
  defaultInsetPx: 12,
  defaultAspect: 4 / 3,
} as const;

function finite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Resolve the two rectangles for a canvas of `width × height` device pixels.
 *
 * Sizes are chosen in CSS pixels (that is the unit the operator's expectations
 * live in: "a 320 px window"), then converted once to device pixels. The sub
 * view is clamped so it can neither grow past 42 % of the canvas nor squeeze
 * the main view below `minMainPx`.
 */
export function splitLayout(options: SplitOptions): SplitLayout {
  const width = Math.max(0, Math.floor(finite(options.width, 0)));
  const height = Math.max(0, Math.floor(finite(options.height, 0)));
  const dpr = Math.max(0.1, finite(options.dpr, 1));
  const cssWidth = width / dpr;
  const cssHeight = height / dpr;

  const inset = Math.max(0, finite(options.insetPx, SUB_VIEW_LIMITS.defaultInsetPx));
  const aspect = Math.max(0.2, finite(options.aspect, SUB_VIEW_LIMITS.defaultAspect));
  const side = options.side ?? 'bottom-right';

  const fits = cssWidth >= SUB_VIEW_LIMITS.minCanvasPx.width
    && cssHeight >= SUB_VIEW_LIMITS.minCanvasPx.height;

  const main: Rect = { x: 0, y: 0, width, height };
  if (!fits) {
    const none = { x: 0, y: 0, width: 0, height: 0 };
    return { main, sub: { ...none }, subCss: { ...none }, dpr, fits };
  }

  // Keep room for the main view where the canvas allows it, but never refuse a
  // window just because the main view would like more: a compact window beats a
  // control that silently does nothing.
  const cap = Math.max(
    SUB_VIEW_LIMITS.minWidthPx,
    Math.min(
      SUB_VIEW_LIMITS.maxWidthPx,
      cssWidth * SUB_VIEW_LIMITS.maxWidthShare,
      cssWidth - 2 * inset - SUB_VIEW_LIMITS.minMainPx,
    ),
  );
  let cssW = clamp(
    finite(options.widthPx, SUB_VIEW_LIMITS.defaultWidthPx),
    SUB_VIEW_LIMITS.minWidthPx,
    cap,
  );
  let cssH = cssW / aspect;

  // A short canvas (a laptop with browser chrome) must not push the window off
  // the bottom edge; keep the aspect and let the width follow it down.
  const maxHeight = Math.max(120, cssHeight - 2 * inset - 32);
  if (cssH > maxHeight) {
    cssH = maxHeight;
    cssW = Math.min(cssW, cssH * aspect);
  }

  const left = side === 'bottom-left' || side === 'top-left';
  const top = side === 'top-left' || side === 'top-right';
  const x = left ? inset : cssWidth - inset - cssW;
  const y = top ? inset : cssHeight - inset - cssH;

  // Integers make the DOM border land on whole pixels; half-pixel frames read
  // as a blurry edge against the 3D view behind them.
  const subCss: Rect = {
    x: Math.round(clamp(x, 0, Math.max(0, cssWidth - cssW))),
    y: Math.round(clamp(y, 0, Math.max(0, cssHeight - cssH))),
    width: Math.round(cssW),
    height: Math.round(cssH),
  };

  const sub: Rect = {
    x: Math.round(subCss.x * dpr),
    y: Math.round(subCss.y * dpr),
    width: Math.max(1, Math.round(subCss.width * dpr)),
    height: Math.max(1, Math.round(subCss.height * dpr)),
  };
  // Rounding can push the rect one pixel past the edge.
  sub.width = Math.min(sub.width, Math.max(1, width - sub.x));
  sub.height = Math.min(sub.height, Math.max(1, height - sub.y));

  return { main, sub, subCss, dpr, fits };
}

/**
 * Convert a top-left rectangle into a WebGL viewport rectangle.
 *
 * Only correct on WebGL2. WebGPU measures from the top-left and luma does not
 * flip, so `x, y, w, h` means the opposite corner there. Render paths must call
 * `toBackendRect(rect, height, yOriginFor(backend))` instead; this function is
 * kept for the WebGL-only layout tests and legacy callers.
 */
export function toGLRect(rect: Rect, canvasHeight: number): Rect {
  const height = Math.max(0, finite(canvasHeight, 0));
  const rectHeight = Math.max(0, rect.height);
  const y = height - (rect.y + rectHeight);
  return {
    x: Math.max(0, rect.x),
    y: Math.max(0, Math.min(Math.max(0, height - rectHeight), y)),
    width: Math.max(0, rect.width),
    height: rectHeight,
  };
}

/**
 * A one-line strip in the same corner, for a canvas that cannot hold a window.
 *
 * Hiding the sub view without a trace reads as a broken control: the operator
 * toggled it on and nothing appeared. A strip keeps the state visible and
 * leaves the close button reachable.
 */
export function collapsedRect(options: {
  width: number;
  height: number;
  dpr?: number;
  insetPx?: number;
  side?: SubViewSide;
  stripHeightPx?: number;
  stripWidthPx?: number;
}): Rect {
  const dpr = Math.max(0.1, finite(options.dpr, 1));
  const cssWidth = Math.max(0, options.width / dpr);
  const cssHeight = Math.max(0, options.height / dpr);
  const inset = Math.max(0, finite(options.insetPx, SUB_VIEW_LIMITS.defaultInsetPx));
  const height = Math.max(20, finite(options.stripHeightPx, 30));
  // A tiny canvas may not fit a 140 px label; shrinking beats overflowing it.
  const width = Math.min(
    Math.max(140, finite(options.stripWidthPx, 236)),
    Math.max(1, cssWidth - 2 * inset),
  );
  const left = options.side === 'bottom-left' || options.side === 'top-left';
  const top = options.side === 'top-left' || options.side === 'top-right';
  const x = left ? inset : Math.max(inset, cssWidth - inset - width);
  const y = top ? inset : Math.max(inset, cssHeight - inset - height);
  return {
    x: Math.round(x * dpr),
    y: Math.round(y * dpr),
    width: Math.max(1, Math.round(width * dpr)),
    height: Math.max(1, Math.round(height * dpr)),
  };
}

/** True when a point in the same space as `rect` falls inside it. */
export function rectContains(rect: Rect, x: number, y: number): boolean {
  return x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height;
}

/** The rectangle a DOM element occupies, rounded, in CSS pixels. */
export function domRect(element: Element): Rect {
  const box = element.getBoundingClientRect();
  return {
    x: Math.round(box.left),
    y: Math.round(box.top),
    width: Math.round(box.width),
    height: Math.round(box.height),
  };
}
