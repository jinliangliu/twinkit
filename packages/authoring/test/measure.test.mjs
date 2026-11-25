import assert from 'node:assert/strict';
import test from 'node:test';

import { createDraft, measureAnchors } from '../dist/index.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const manifest = {
  schemaVersion: 1,
  assetId: 'lib_demo_v1',
  version: '1.0.0',
  units: 'm',
  rootId: 'root',
  triangleCount: 12,
  glb: { uri: 'demo.glb', bytes: 1 },
  source: { type: 'gltf', name: 'demo.glb' },
  anchors: [
    { id: 'center', nodeId: 'root', kind: 'center', position: [0, 0, 0], axis: [0, 1, 0] },
    { id: 'face_+y', nodeId: 'root', name: 'Top', kind: 'mount', position: [0, 1, 0], axis: [0, 1, 0], derived: true },
    { id: 'face_-y', nodeId: 'root', name: 'Bottom', kind: 'mount', position: [0, -1, 0], axis: [0, -1, 0], derived: true },
    { id: 'face_+x', nodeId: 'root', name: 'Right', kind: 'mount', position: [1, 0, 0], axis: [1, 0, 0], derived: true },
  ],
  nodes: [{ id: 'root', kind: 'assembly', meshIndex: null, transform: identity }],
};
const manifests = [manifest];

function draftWith(nodes) {
  const draft = createDraft({ assemblyId: 'measure_demo' });
  for (const node of nodes) {
    draft.nodes.push({
      assetId: 'lib_demo_v1',
      rotation: [0, 0, 0, 1],
      constraint: 'fixed',
      axis: [0, 1, 0],
      ...node,
    });
  }
  return draft;
}

const near = (a, b, tolerance = 1e-6) => Math.abs(a - b) <= tolerance;

test('measures the straight-line distance between two anchors', () => {
  const draft = draftWith([
    { id: 'body', position: [0, 0, 0] },
    { id: 'wheel', position: [1.2, 0.3, 0.4] },
  ]);

  const result = measureAnchors(
    draft,
    manifests,
    { nodeId: 'body', anchorId: 'center' },
    { nodeId: 'wheel', anchorId: 'center' },
  );

  assert.ok(near(result.distance, Math.hypot(1.2, 0.3, 0.4)));
  assert.deepEqual(result.delta.map((value) => Math.round(value * 1e6) / 1e6), [1.2, 0.3, 0.4]);
});

test('the distance follows the parent chain, not the local numbers', () => {
  const draft = draftWith([
    { id: 'stem', position: [0, 0.5, 0], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
    { id: 'wheel', parentId: 'stem', position: [0, 0.4, 0] },
  ]);

  const result = measureAnchors(
    draft,
    manifests,
    { nodeId: 'wheel', anchorId: 'center' },
    { nodeId: 'wheel', anchorId: 'face_+x' },
  );

  // The wheel sits at (0, 0.9, 0); its +X face points at world -Z after the
  // stem's 90° rotation, so the span is exactly one metre.
  assert.ok(near(result.distance, 1));
  assert.ok(near(result.from[0], 0) && near(result.from[1], 0.9) && near(result.from[2], 0));
  assert.ok(near(result.to[0], 0) && near(result.to[1], 0.9) && near(result.to[2], -1));
});

test('an anchor may be measured against another on the same part', () => {
  const draft = draftWith([{ id: 'body', position: [0, 0, 0] }]);
  const result = measureAnchors(
    draft,
    manifests,
    { nodeId: 'body', anchorId: 'face_+y' },
    { nodeId: 'body', anchorId: 'face_-y' },
  );
  assert.ok(near(result.distance, 2));
});

test('a missing anchor fails loudly rather than reporting zero', () => {
  const draft = draftWith([{ id: 'body' }, { id: 'wheel', position: [1, 0, 0] }]);
  assert.throws(
    () =>
      measureAnchors(
        draft,
        manifests,
        { nodeId: 'body', anchorId: 'nope' },
        { nodeId: 'wheel', anchorId: 'center' },
      ),
    /no anchor "nope"/,
  );
});
