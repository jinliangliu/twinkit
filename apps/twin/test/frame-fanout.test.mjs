import assert from 'node:assert/strict';
import test from 'node:test';

import { FrameFanout } from '../dist/frame-fanout.js';

/** A sink that records writes and can be told how much room it has. */
function sink({ accepts = Infinity } = {}) {
  const written = [];
  let room = accepts;
  return {
    written,
    get room() {
      return room;
    },
    // `write()` returning false is the contract Node uses for a full socket.
    write(chunk) {
      if (room <= 0) return false;
      room -= 1;
      written.push(chunk);
      return true;
    },
    drain(next = accepts) {
      room = next;
    },
  };
}

test('non-state backpressure also prevents unbounded state writes', () => {
  const fanout = new FrameFanout(); const stream = sink();
  fanout.add(stream); fanout.markCongested(stream);
  fanout.broadcast('current');
  assert.deepEqual(stream.written, []);
  fanout.resume(stream);
  assert.deepEqual(stream.written, ['current']);
});

test('一帧只序列化一次，所有流拿到同一份字节', () => {
  const fanout = new FrameFanout();
  const a = sink();
  const b = sink();
  fanout.add(a);
  fanout.add(b);

  fanout.broadcast('data: 1\n\n');
  fanout.broadcast('data: 2\n\n');

  assert.deepEqual(a.written, ['data: 1\n\n', 'data: 2\n\n']);
  assert.deepEqual(b.written, a.written);
  assert.equal(fanout.stats.frames, 2);
  assert.equal(fanout.stats.bytes, 2 * 2 * 'data: 1\n\n'.length);
  assert.equal(fanout.stats.skipped, 0);
});

test('背压的流被跳过，新帧取代它尚未发出的帧', () => {
  const fanout = new FrameFanout();
  const slow = sink({ accepts: 1 });
  const fast = sink();
  fanout.add(slow);
  fanout.add(fast);

  fanout.broadcast('a');
  // The first write filled the socket, so the second must not queue behind it.
  assert.equal(slow.written.length, 1);
  assert.equal(slow.written[0], 'a');

  fanout.broadcast('b');
  fanout.broadcast('c');

  assert.deepEqual(slow.written, ['a'], '背压期间不再向慢流写入');
  assert.deepEqual(fast.written, ['a', 'b', 'c'], '快流不受影响');
  assert.equal(fanout.stats.frames, 3);
  assert.equal(fanout.stats.skipped, 1, "'b' 已交给 Node 缓冲，之后只有 'c' 被丢弃");
  assert.equal(fanout.pending, 'c');
});

test('drain 只补发最新的那一帧，且只补一次', () => {
  const fanout = new FrameFanout();
  const slow = sink({ accepts: 1 });
  fanout.add(slow);

  fanout.broadcast('a'); // fills the socket
  fanout.broadcast('b'); // skipped: socket still full
  fanout.broadcast('c'); // skipped as well

  slow.drain();
  fanout.resume(slow);

  assert.deepEqual(slow.written, ['a', 'c'], '补发的是当前帧，不是排队的第一帧');

  // A duplicate drain must not duplicate the frame.
  fanout.resume(slow);
  assert.deepEqual(slow.written, ['a', 'c']);
});

test('drain 时仍然没空间，就继续等下一次', () => {
  const fanout = new FrameFanout();
  const stuck = sink({ accepts: 0 });
  fanout.add(stuck);

  fanout.broadcast('a');
  assert.equal(stuck.written.length, 0, '第一次写入就背压');

  fanout.resume(stuck); // still full
  assert.equal(stuck.written.length, 0);
  assert.equal(fanout.pending, 'a', '帧仍然留着，等下一次 drain');

  stuck.drain(1);
  fanout.resume(stuck);
  assert.deepEqual(stuck.written, ['a']);
});

test('移除的流不再收到补发，也不会留下背压状态', () => {
  const fanout = new FrameFanout();
  const slow = sink({ accepts: 0 });
  fanout.add(slow);
  fanout.broadcast('a');

  fanout.delete(slow);
  assert.equal(fanout.size, 0);
  assert.equal(fanout.isCongested(slow), false, '状态随流一起丢掉');

  slow.drain();
  fanout.resume(slow);
  assert.equal(slow.written.length, 0);
});

test('没有流时不产生帧，也不保留旧帧', () => {
  const fanout = new FrameFanout();
  fanout.broadcast('a');
  assert.equal(fanout.stats.frames, 0, '没人看的时候不该计入发送');
  assert.equal(fanout.pending, undefined);
});

test('字节数是真实 UTF-8 字节，不是字符数', () => {
  const fanout = new FrameFanout();
  const one = sink();
  fanout.add(one);
  // A label with Chinese characters is the case where `length` under-counts.
  const frame = 'data: {"label":"调压站"}\n\n';
  fanout.broadcast(frame);
  assert.equal(fanout.stats.bytes, Buffer.byteLength(frame));
});
