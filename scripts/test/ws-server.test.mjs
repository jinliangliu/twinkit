import assert from 'node:assert/strict';
import test from 'node:test';

import { acceptKey, decodeFrames, encodeFrame, OPCODES } from '../lib/ws-server.js';
import { sampleValue } from '../lib/mock-gateway.js';

/** Build a masked client frame, the way a browser would send it. */
function clientFrame(text, { opcode = OPCODES.text, mask = Buffer.from([1, 2, 3, 4]) } = {}) {
  const payload = Buffer.from(text, 'utf8');
  const masked = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | masked.length]), mask, masked]);
}

test('the handshake accept key matches the RFC 6455 example', () => {
  // Key and expected accept value are taken verbatim from RFC 6455 §1.3.
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('server frames pick the right length encoding', () => {
  const short = encodeFrame('x'.repeat(125));
  assert.equal(short[1], 125);
  assert.equal(short.length, 2 + 125);

  const medium = encodeFrame('x'.repeat(126));
  assert.equal(medium[1], 126);
  assert.equal(medium.readUInt16BE(2), 126);
  assert.equal(medium.length, 4 + 126);

  const long = encodeFrame('x'.repeat(70_000));
  assert.equal(long[1], 127);
  assert.equal(Number(long.readBigUInt64BE(2)), 70_000);
  assert.equal(long.length, 10 + 70_000);
  assert.equal(long[0], 0x81, 'FIN set, text opcode, never masked');
});

test('client frames are unmasked and split on frame boundaries', () => {
  const first = clientFrame('{"type":"telemetry"}');
  const second = clientFrame('x', { opcode: OPCODES.close });
  const { frames, rest } = decodeFrames(Buffer.concat([first, second]));

  assert.equal(rest.length, 0);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].payload.toString(), '{"type":"telemetry"}');
  assert.equal(frames[0].opcode, OPCODES.text);
  assert.equal(frames[1].opcode, OPCODES.close);
});

test('a partial frame is buffered instead of misparsed', () => {
  const frame = clientFrame('{"type":"telemetry"}');
  const { frames, rest } = decodeFrames(frame.subarray(0, 6));

  assert.equal(frames.length, 0);
  assert.equal(rest.length, 6);

  const completed = decodeFrames(Buffer.concat([rest, frame.subarray(6)]));
  assert.equal(completed.frames.length, 1);
});

test('an unmasked client frame is a protocol error', () => {
  const payload = Buffer.from('{}', 'utf8');
  const frame = Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  assert.throws(() => decodeFrames(frame), /masked/);
});

test('scenarios stay inside their bounds and repeat with the period', () => {
  const options = { min: -10, max: 40, periodMs: 4000 };
  const samples = Array.from({ length: 41 }, (_, index) => sampleValue(index * 100, options));

  assert.equal(Math.min(...samples), -10);
  assert.equal(Math.max(...samples), 40);
  assert.equal(sampleValue(0, options), -10, 'sweep starts at min');
  assert.equal(sampleValue(2000, options), 40, 'and peaks at half period');
  assert.equal(sampleValue(4000, options), sampleValue(0, options), 'period is exact');

  assert.equal(sampleValue(0, { ...options, scenario: 'step' }), -10);
  assert.equal(sampleValue(2500, { ...options, scenario: 'step' }), 40);
  assert.equal(sampleValue(9999, { ...options, scenario: 'idle' }), -10);
});
