import assert from 'node:assert/strict';
import test from 'node:test';

import { ease, motionNodeIds, motionPhase, sampleMotionClip, sampleMotionTrack } from '../dist/index.js';

const clip = (overrides = {}) => ({
  id: 'motion_1',
  duration: 4,
  loop: 'once',
  tracks: [
    {
      nodeId: 'valve_handwheel_01',
      keys: [
        { time: 0, value: 0 },
        { time: 2, value: 90, ease: 'linear' },
        { time: 4, value: 0 },
      ],
    },
  ],
  ...overrides,
});

const near = (a, b, tolerance = 1e-9) => Math.abs(a - b) < tolerance;

test('a track holds its end values outside the authored range', () => {
  const track = clip().tracks[0];
  assert.equal(sampleMotionTrack(track, -5), 0);
  assert.equal(sampleMotionTrack(track, 0), 0);
  assert.equal(sampleMotionTrack(track, 2), 90);
  assert.equal(sampleMotionTrack(track, 99), 0);
});

test('linear interpolation reaches the midpoint at half the span', () => {
  const track = clip().tracks[0];
  assert.equal(sampleMotionTrack(track, 1), 45);
  assert.equal(sampleMotionTrack(track, 3), 45);
});

test('easing changes the shape, not the endpoints', () => {
  const track = {
    nodeId: 'n',
    keys: [
      { time: 0, value: 0, ease: 'ease-in' },
      { time: 1, value: 100 },
    ],
  };
  assert.equal(sampleMotionTrack(track, 0), 0);
  assert.equal(sampleMotionTrack(track, 1), 100);
  // ease-in is below the straight line at the midpoint.
  assert.ok(sampleMotionTrack(track, 0.5) < 50);

  const stepped = { nodeId: 'n', keys: [{ time: 0, value: 0, ease: 'step' }, { time: 1, value: 100 }] };
  assert.equal(sampleMotionTrack(stepped, 0.99), 0);
  assert.equal(sampleMotionTrack(stepped, 1), 100);
});

test('ease maps onto [0, 1] and clamps its input', () => {
  for (const easing of ['linear', 'ease-in', 'ease-out', 'ease-in-out', 'step']) {
    assert.equal(ease(-1, easing), 0);
    assert.equal(ease(2, easing), 1);
  }
  assert.ok(near(ease(0.5, 'ease-in-out'), 0.5));
});

test('once finishes at the duration; loop wraps; pingpong returns', () => {
  assert.deepEqual(motionPhase(4, 'once', 2), { time: 2, phase: 0.5, finished: false });
  assert.deepEqual(motionPhase(4, 'once', 5), { time: 4, phase: 1, finished: true });

  const looped = motionPhase(4, 'loop', 5);
  assert.equal(looped.time, 1);
  assert.equal(looped.finished, false);

  // 5 s into a 4 s ping-pong is 3 s through the return leg.
  const pingpong = motionPhase(4, 'pingpong', 5);
  assert.equal(pingpong.time, 3);
  assert.equal(pingpong.phase, 0.75);
});

test('a clip samples every track and reports the phase', () => {
  const frame = sampleMotionClip(clip(), 1);
  assert.deepEqual(frame.values, { valve_handwheel_01: 45 });
  assert.equal(frame.phase, 0.25);
  assert.equal(frame.finished, false);
  assert.equal(sampleMotionClip(clip(), 4).finished, true);
});

test('a looping clip never finishes and the value wraps with it', () => {
  const looping = clip({ loop: 'loop' });
  const frame = sampleMotionClip(looping, 4.5);
  assert.equal(frame.finished, false);
  assert.equal(frame.values.valve_handwheel_01, 22.5);
});

test('sampling the same instant twice is identical, whatever came before', () => {
  const motion = clip();
  const first = sampleMotionClip(motion, 1.25);
  sampleMotionClip(motion, 3.9);
  const again = sampleMotionClip(motion, 1.25);
  assert.deepEqual(first.values, again.values);
});

test('a single key holds its value for the whole clip', () => {
  const single = { id: 'm', duration: 2, tracks: [{ nodeId: 'a', keys: [{ time: 1, value: 30 }] }] };
  assert.equal(sampleMotionClip(single, 0).values.a, 30);
  assert.equal(sampleMotionClip(single, 2).values.a, 30);
});

test('motionNodeIds deduplicates and keeps track order', () => {
  const multi = clip({
    tracks: [
      { nodeId: 'b', keys: [{ time: 0, value: 0 }] },
      { nodeId: 'a', keys: [{ time: 0, value: 0 }] },
      { nodeId: 'b', keys: [{ time: 1, value: 1 }] },
    ],
  });
  assert.deepEqual(motionNodeIds(multi), ['b', 'a']);
});

test('a non-positive duration is a programming error, not an empty clip', () => {
  assert.throws(() => motionPhase(0, 'once', 1), /positive/);
  assert.throws(() => sampleMotionClip(clip({ duration: -1 }), 1), /positive/);
});
