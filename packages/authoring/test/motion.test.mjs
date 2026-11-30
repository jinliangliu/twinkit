import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  addMotionKey,
  cloneMotion,
  createDraft,
  fromDefinition,
  lastKeyTime,
  preflight,
  removeMotionKey,
  removeMotionTrack,
  removeNode,
  setMotionSettings,
  toDefinition,
  trackOf,
} from '../dist/index.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (relative) => JSON.parse(readFileSync(path.join(repo, relative), 'utf8'));

const valveDefinition = read('examples/valve-assembly/Assembly_Definition.json');
const valveManifest = read('examples/joint-animation/valve.asset.json');

const jointDraft = () => fromDefinition(valveDefinition);

test('the first key creates a clip with a usable default length', () => {
  const draft = jointDraft();
  assert.equal(draft.motion, undefined);

  const clip = addMotionKey(draft, 'valve_handwheel_01', { time: 0, value: 0 });
  assert.equal(clip.id, 'motion_1');
  assert.equal(clip.duration, 4);
  assert.equal(clip.loop, 'loop');
  assert.deepEqual(clip.tracks, [{ nodeId: 'valve_handwheel_01', keys: [{ time: 0, value: 0 }] }]);
});

test('a key past the end extends the clip instead of failing', () => {
  const draft = jointDraft();
  addMotionKey(draft, 'valve_handwheel_01', { time: 0, value: 0 });
  addMotionKey(draft, 'valve_handwheel_01', { time: 6.5, value: 90 });
  assert.equal(draft.motion.duration, 6.5);
  assert.deepEqual(draft.motion.tracks[0].keys.map((key) => key.time), [0, 6.5]);
});

test('a second key at the same instant replaces the value, not the key', () => {
  const draft = jointDraft();
  addMotionKey(draft, 'valve_handwheel_01', { time: 1, value: 10 });
  addMotionKey(draft, 'valve_handwheel_01', { time: 1.00001, value: 40 });
  assert.equal(draft.motion.tracks[0].keys.length, 1);
  assert.equal(draft.motion.tracks[0].keys[0].value, 40);
});

test('keys stay sorted whichever order they were added in', () => {
  const draft = jointDraft();
  addMotionKey(draft, 'valve_stem_01', { time: 2, value: 90 });
  addMotionKey(draft, 'valve_stem_01', { time: 0.5, value: 0 });
  addMotionKey(draft, 'valve_stem_01', { time: 1.25, value: 45 });
  assert.deepEqual(
    trackOf(draft, 'valve_stem_01').keys.map((key) => [key.time, key.value]),
    [[0.5, 0], [1.25, 45], [2, 90]],
  );
});

test('removing the last key removes the track with it', () => {
  const draft = jointDraft();
  addMotionKey(draft, 'valve_handwheel_01', { time: 0, value: 0 });
  addMotionKey(draft, 'valve_handwheel_01', { time: 1, value: 30 });
  assert.equal(removeMotionKey(draft, 'valve_handwheel_01', 1), true);
  assert.equal(draft.motion.tracks[0].keys.length, 1);
  assert.equal(removeMotionKey(draft, 'valve_handwheel_01', 3), false);
  assert.equal(removeMotionTrack(draft, 'valve_handwheel_01'), true);
  assert.deepEqual(draft.motion.tracks, []);
});

test('shortening the clip below a key is refused, with the reason', () => {
  const draft = jointDraft();
  addMotionKey(draft, 'valve_handwheel_01', { time: 3, value: 90 });
  assert.throws(() => setMotionSettings(draft, { duration: 2 }), /fall outside/);
  assert.equal(draft.motion.duration, 4);
  setMotionSettings(draft, { duration: 3 });
  assert.equal(draft.motion.duration, 3);
});

test('deleting a node drops its track so the document still validates', () => {
  const draft = jointDraft();
  addMotionKey(draft, 'valve_handwheel_01', { time: 0, value: 0 });
  addMotionKey(draft, 'valve_stem_01', { time: 0, value: 0 });
  removeNode(draft, 'valve_handwheel_01');
  assert.equal(draft.motion.tracks.some((track) => track.nodeId === 'valve_handwheel_01'), false);
  assert.equal(preflight(draft, [valveManifest]).validation.ok, true);
});

test('motion survives a publish round trip and does not alias the draft', () => {
  const draft = jointDraft();
  addMotionKey(draft, 'valve_handwheel_01', { time: 0, value: 0, ease: 'ease-in-out' });
  addMotionKey(draft, 'valve_handwheel_01', { time: 2, value: 90 });

  const definition = toDefinition(draft);
  assert.equal(definition.motion.duration, 4);
  assert.equal(definition.motion.tracks[0].keys[1].value, 90);

  // Editing the draft after export must not rewrite the exported document.
  addMotionKey(draft, 'valve_handwheel_01', { time: 3, value: 10 });
  assert.equal(definition.motion.tracks[0].keys.length, 2);

  const reopened = fromDefinition(definition);
  assert.deepEqual(reopened.motion, definition.motion);
  reopened.motion.tracks[0].keys[0].value = 5;
  assert.equal(definition.motion.tracks[0].keys[0].value, 0);
});

test('cloneMotion copies keys and easing without sharing arrays', () => {
  const draft = jointDraft();
  const clip = addMotionKey(draft, 'valve_handwheel_01', { time: 0.5, value: 12, ease: 'step' });
  const copy = cloneMotion(clip);
  assert.deepEqual(copy, clip);
  copy.tracks[0].keys[0].value = 99;
  assert.equal(clip.tracks[0].keys[0].value, 12);
});

test('preflight flags a clip that drives a fixed part', () => {
  const draft = jointDraft();
  addMotionKey(draft, 'valve_handwheel_01', { time: 0, value: 0 });
  draft.nodes.find((node) => node.id === 'valve_handwheel_01').constraint = 'fixed';

  const result = preflight(draft, [valveManifest]);
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((warning) => warning.code === 'motion-fixed-joint'));
});

test('preflight flags keys outside the joint limits', () => {
  const draft = jointDraft();
  addMotionKey(draft, 'valve_handwheel_01', { time: 0, value: 0 });
  addMotionKey(draft, 'valve_handwheel_01', { time: 1, value: 200 });

  const result = preflight(draft, [valveManifest]);
  const warning = result.warnings.find((item) => item.code === 'motion-out-of-limits');
  assert.ok(warning);
  assert.match(warning.message, /valve_handwheel_01/);
});

test('preflight counts keyframes and reports an empty clip', () => {
  const draft = jointDraft();
  addMotionKey(draft, 'valve_handwheel_01', { time: 0, value: 0 });
  addMotionKey(draft, 'valve_stem_01', { time: 0, value: 0 });
  addMotionKey(draft, 'valve_stem_01', { time: 2, value: 90 });

  const result = preflight(draft, [valveManifest]);
  assert.equal(result.stats.motionKeys, 3);

  const empty = createDraft({ assemblyId: 'empty', version: '1.0.0' });
  empty.motion = { id: 'motion_1', duration: 4, tracks: [] };
  assert.ok(preflight(empty, []).warnings.some((warning) => warning.code === 'empty-motion'));
});

test('publishing never emits a clip with no keys', () => {
  const draft = jointDraft();
  draft.motion = { id: 'motion_1', duration: 4, tracks: [{ nodeId: 'valve_handwheel_01', keys: [] }] };
  assert.equal(toDefinition(draft).motion, undefined);

  addMotionKey(draft, 'valve_handwheel_01', { time: 0, value: 0 });
  assert.equal(toDefinition(draft).motion?.tracks[0]?.keys.length, 1);
});

test('lastKeyTime ignores track order', () => {
  const draft = jointDraft();
  addMotionKey(draft, 'valve_handwheel_01', { time: 1.5, value: 0 });
  addMotionKey(draft, 'valve_stem_01', { time: 2.75, value: 0 });
  assert.equal(lastKeyTime(draft.motion), 2.75);
});

test('a key for an unknown node is refused at the source', () => {
  assert.throws(() => addMotionKey(jointDraft(), 'no_such_node', { time: 0, value: 0 }), /Unknown draft node/);
});
