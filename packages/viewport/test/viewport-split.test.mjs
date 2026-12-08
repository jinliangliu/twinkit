/**
 * Sub view layout: the arithmetic three consumers have to agree on.
 *
 * The GPU wants device pixels with the origin at the bottom left; the DOM and
 * pointer events want CSS pixels from the top left. A sign or scale error here
 * is invisible in code review and obvious on screen as a window half a screen
 * off, so the conversion is tested rather than eyeballed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  collapsedRect,
  rectContains,
  splitLayout,
  toGLRect,
  SUB_VIEW_LIMITS,
} from '../dist/viewport-split.js';

const canvas = { width: 1440, height: 900, dpr: 1 };

test('the sub view sits in the bottom-right corner, inset from both edges', () => {
  const layout = splitLayout({ ...canvas, widthPx: 320 });
  assert.equal(layout.fits, true);
  assert.deepEqual(layout.main, { x: 0, y: 0, width: 1440, height: 900 });
  // 320 CSS wide, 4:3 tall, 12 px from the right and bottom.
  assert.equal(layout.subCss.width, 320);
  assert.equal(layout.subCss.height, 240);
  assert.equal(layout.subCss.x, 1440 - 12 - 320);
  assert.equal(layout.subCss.y, 900 - 12 - 240);
  // At dpr 1 the device rect is the CSS rect.
  assert.deepEqual(layout.sub, layout.subCss);
});

test('other corners mirror the two offsets', () => {
  const corners = {
    'bottom-right': { x: 1440 - 12 - 320, y: 900 - 12 - 240 },
    'bottom-left': { x: 12, y: 900 - 12 - 240 },
    'top-right': { x: 1440 - 12 - 320, y: 12 },
    'top-left': { x: 12, y: 12 },
  };
  for (const [side, expected] of Object.entries(corners)) {
    const { subCss } = splitLayout({ ...canvas, widthPx: 320, side });
    assert.equal(subCss.x, expected.x, `${side} x`);
    assert.equal(subCss.y, expected.y, `${side} y`);
  }
});

test('device pixels follow the device pixel ratio', () => {
  const layout = splitLayout({ width: 2880, height: 1800, dpr: 2, widthPx: 320 });
  assert.equal(layout.subCss.width, 320);
  assert.equal(layout.sub.width, 640);
  assert.equal(layout.sub.height, 480);
  assert.equal(layout.sub.x, 2880 - 24 - 640);
  assert.equal(layout.sub.y, 1800 - 24 - 480);
  // The CSS rectangle is in CSS pixels, not device pixels.
  assert.equal(layout.subCss.x, 1440 - 12 - 320);
});

test('the window is clamped so the main view keeps room', () => {
  const layout = splitLayout({ width: 800, height: 600, dpr: 1, widthPx: 560 });
  // 45 % of 800 is 360, which is the binding cap here.
  assert.equal(layout.subCss.width, 360);
  const wide = splitLayout({ width: 1400, height: 900, dpr: 1, widthPx: 900 });
  assert.equal(wide.subCss.width, SUB_VIEW_LIMITS.maxWidthPx);
  const narrow = splitLayout({ width: 1200, height: 800, dpr: 1, widthPx: 10 });
  assert.equal(narrow.subCss.width, SUB_VIEW_LIMITS.minWidthPx);
});

test('a narrow canvas still gets a compact window', () => {
  const layout = splitLayout({ width: 512, height: 400, dpr: 1 });
  assert.equal(layout.fits, true);
  // The binding cap is the room the main view keeps, not the 45 % share.
  assert.equal(layout.subCss.width, 512 - 24 - 260);
  assert.ok(layout.subCss.x + layout.subCss.width <= 512);
});

test('a canvas too small for both views reports no fit and a zero rect', () => {
  const layout = splitLayout({ width: 180, height: 140, dpr: 1 });
  assert.equal(layout.fits, false);
  assert.equal(layout.sub.width, 0);
  assert.equal(layout.subCss.width, 0);
  // The main view is still the whole canvas: the caller just skips the pass.
  assert.deepEqual(layout.main, { x: 0, y: 0, width: 180, height: 140 });
});

test('a short canvas shrinks the window instead of pushing it off the edge', () => {
  const layout = splitLayout({ width: 1000, height: 500, dpr: 1, widthPx: 400 });
  assert.equal(layout.fits, true);
  assert.ok(layout.subCss.height <= 500 - 2 * 12);
  assert.ok(layout.subCss.y >= 0);
  assert.ok(layout.subCss.y + layout.subCss.height <= 500);
  // The aspect is kept: a squashed window would distort the part.
  const ratio = layout.subCss.width / layout.subCss.height;
  assert.ok(Math.abs(ratio - 4 / 3) < 0.02, `aspect ${ratio}`);
});

test('the GL rectangle flips y into the bottom-left origin', () => {
  const rect = { x: 100, y: 50, width: 200, height: 120 };
  const gl = toGLRect(rect, 900);
  assert.equal(gl.x, 100);
  assert.equal(gl.y, 900 - (50 + 120));
  assert.equal(gl.width, 200);
  assert.equal(gl.height, 120);
  // A rect pinned to the bottom edge maps to y = 0.
  assert.equal(toGLRect({ x: 0, y: 780, width: 10, height: 120 }, 900).y, 0);
  assert.equal(toGLRect({ x: 0, y: 0, width: 10, height: 120 }, 900).y, 780);
});

test('the GL rectangle never leaves the canvas after rounding', () => {
  const gl = toGLRect({ x: -5, y: -5, width: 4000, height: 4000 }, 900);
  assert.ok(gl.x >= 0);
  assert.ok(gl.y >= 0);
  const layout = splitLayout({ width: 1441, height: 901, dpr: 1.5, widthPx: 333 });
  assert.ok(layout.sub.x + layout.sub.width <= 1441);
  assert.ok(layout.sub.y + layout.sub.height <= 901);
});

test('hit-testing uses the same rectangle the frame is drawn in', () => {
  const { subCss } = splitLayout({ ...canvas, widthPx: 320 });
  const inside = rectContains(subCss, subCss.x + 1, subCss.y + 1);
  const outside = rectContains(subCss, subCss.x - 1, subCss.y + 1);
  const bottomEdge = rectContains(subCss, subCss.x + 1, subCss.y + subCss.height);
  assert.equal(inside, true);
  assert.equal(outside, false);
  // The bottom and right edges are exclusive: two adjacent rectangles must not
  // both claim the same pixel.
  assert.equal(bottomEdge, false);
});

test('degenerate sizes do not produce NaN rectangles', () => {
  for (const input of [
    { width: 0, height: 0 },
    { width: Number.NaN, height: 900 },
    { width: 1440, height: 900, dpr: 0 },
    { width: 1440, height: 900, dpr: Number.NaN, widthPx: Number.NaN },
  ]) {
    const layout = splitLayout(input);
    for (const value of [
      layout.main.x, layout.main.y, layout.main.width, layout.main.height,
      layout.sub.x, layout.sub.y, layout.sub.width, layout.sub.height,
      layout.subCss.x, layout.subCss.y, layout.subCss.width, layout.subCss.height,
    ]) {
      assert.ok(Number.isFinite(value), `non-finite in ${JSON.stringify(input)}`);
    }
    assert.equal(layout.sub.width, Math.round(layout.sub.width));
  }
});

test('the collapsed strip stays in the corner on a canvas too small for a window', () => {
  const strip = collapsedRect({ width: 640, height: 400, dpr: 1 });
  assert.ok(strip.width >= 140);
  assert.ok(strip.height >= 20);
  assert.ok(strip.x >= 0 && strip.x + strip.width <= 640, `${strip.x}+${strip.width}`);
  assert.ok(strip.y >= 0 && strip.y + strip.height <= 400, `${strip.y}+${strip.height}`);
  // Bottom-right by default, inset like the window it replaces.
  assert.equal(strip.height, 30);
  assert.equal(strip.x + strip.width, 640 - 12);
});

test('the collapsed strip never overflows a very narrow canvas', () => {
  const strip = collapsedRect({ width: 200, height: 160, dpr: 2, stripWidthPx: 320 });
  assert.ok(strip.x >= 0);
  assert.ok(strip.x + strip.width <= 200);
  assert.ok(strip.y + strip.height <= 160);
});

test('the collapsed strip follows the chosen corner', () => {
  const left = collapsedRect({ width: 800, height: 500, dpr: 1, side: 'top-left' });
  assert.equal(left.x, SUB_VIEW_LIMITS.defaultInsetPx);
  assert.equal(left.y, SUB_VIEW_LIMITS.defaultInsetPx);
});
