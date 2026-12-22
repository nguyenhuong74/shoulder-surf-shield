'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const {
  createDemoServer,
  parseFrameHeader,
  TimestampRebaser,
} = require('../server/demo-server');
const { ShieldCore } = require('../src/shield-core');

test('parseFrameHeader accepts SSF1 packets and rejects garbage', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const buf = Buffer.alloc(12 + jpeg.length);
  buf.write('SSF1', 0, 'ascii');
  buf.writeUInt16LE(640, 4);
  buf.writeUInt16LE(480, 6);
  buf.writeUInt32LE(123456789, 8);
  jpeg.copy(buf, 12);
  const frame = parseFrameHeader(buf);
  assert.equal(frame.width, 640);
  assert.equal(frame.height, 480);
  assert.equal(frame.timestampUs, 123456789);
  assert.deepEqual([...frame.jpeg], [...jpeg]);

  assert.equal(parseFrameHeader(Buffer.from('nope')), null);
  assert.equal(parseFrameHeader(Buffer.alloc(4)), null);
  const badDims = Buffer.from(buf);
  badDims.writeUInt16LE(0, 4);
  assert.equal(parseFrameHeader(badDims), null);
});

test('TimestampRebaser is strictly increasing and flags >2s gaps', () => {
  const r = new TimestampRebaser();
  const a = r.next(5_000_000);
  const b = r.next(5_033_333);
  const dup = r.next(5_033_333); // duplicate capture ts
  assert.ok(b.timestampUs > a.timestampUs);
  assert.ok(dup.timestampUs > b.timestampUs);
  assert.equal(a.gap, false);
  const afterPause = r.next(5_033_333 + 3_000_000);
  assert.equal(afterPause.gap, true);
  r.reset();
  const fresh = r.next(100);
  assert.equal(fresh.gap, false);
});

async function withServer(fn) {
  const demo = createDemoServer({ simulator: true, token: 'test-token', ttlMinutes: 0 });
  const addr = await demo.listen(0);
  try {
    await fn(`127.0.0.1:${addr.port}`);
  } finally {
    await demo.close();
  }
}

test('websocket requires the one-time token', async () => {
  await withServer(async (host) => {
    const bad = new WebSocket(`ws://${host}/ws?t=wrong-token`);
    const badResult = await new Promise((resolve) => {
      bad.on('open', () => resolve('open'));
      bad.on('error', () => resolve('error'));
    });
    assert.equal(badResult, 'error');

    const good = new WebSocket(`ws://${host}/ws?t=test-token`);
    const hello = await new Promise((resolve, reject) => {
      good.on('message', (data) => resolve(JSON.parse(data.toString())));
      good.on('error', reject);
    });
    assert.equal(hello.type, 'hello');
    assert.equal(hello.mode, 'simulator');
    good.close();
  });
});

test('simulator signals over websocket drive ShieldCore lock/unlock', async () => {
  await withServer(async (host) => {
    const ws = new WebSocket(`ws://${host}/ws?t=test-token`);
    const core = new ShieldCore();
    const transitions = [];
    core.onTransition((e) => transitions.push(e.type));
    await new Promise((resolve) => ws.on('open', resolve));

    const send = (action) => ws.send(JSON.stringify({ type: 'sim', action }));
    const waitFor = async (predicate, timeoutMs = 6000) => {
      const t0 = Date.now();
      while (!predicate()) {
        if (Date.now() - t0 > timeoutMs) throw new Error('timed out waiting for transition');
        await new Promise((r) => setTimeout(r, 50));
      }
    };

    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'signal') core.update(msg.signal, Date.now());
    });

    send('return');
    await waitFor(() => core.present);
    assert.equal(core.state, 'unlocked');

    send('leave');
    await waitFor(() => core.state === 'locked');

    send('return');
    await new Promise((r) => setTimeout(r, 300));
    send('blink');
    await new Promise((r) => setTimeout(r, 600));
    send('blink');
    await waitFor(() => core.state === 'unlocked');

    send('secondPersonArrives');
    await waitFor(() => core.state === 'locked');
    assert.deepEqual(
      transitions.filter((t) => t === 'locked' || t === 'unlocked'),
      ['locked', 'unlocked', 'locked'],
    );
    ws.close();
  });
});
