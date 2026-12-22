'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RecordReadiness } = require('../src/record-readiness');

const FULL = { present: true, multipleFaces: false, pulseRate: 72, breathingRate: 14 };

test('not ready while any signal is missing, and names what is missing', () => {
  const gate = new RecordReadiness();
  let snap = gate.update({ present: false, pulseRate: null, breathingRate: null }, 0);
  assert.equal(snap.ready, false);
  assert.deepEqual(snap.missing, ['presence', 'vitals']);

  snap = gate.update({ present: true, pulseRate: null, breathingRate: null }, 1000);
  assert.deepEqual(snap.missing, ['vitals']);
  assert.equal(snap.presentForMs, 0);

  // One vital is enough: breathing alone, then pulse alone.
  snap = gate.update({ present: true, pulseRate: null, breathingRate: 14 }, 2000);
  assert.deepEqual(snap.missing, []);
  assert.equal(snap.presentForMs, 1000);
  snap = gate.update({ present: true, pulseRate: 72, breathingRate: null }, 3000);
  assert.deepEqual(snap.missing, []);
});

test('ready only after presence + a vital sustained together', () => {
  const gate = new RecordReadiness({ sustainMs: 3000 });
  assert.equal(gate.update(FULL, 0).ready, false);
  assert.equal(gate.update(FULL, 2999).ready, false);
  const snap = gate.update(FULL, 3000);
  assert.equal(snap.ready, true);
  assert.deepEqual(snap.missing, []);
  assert.equal(snap.sustainProgress, 1);
});

test('a dropout restarts the sustain window', () => {
  const gate = new RecordReadiness({ sustainMs: 3000 });
  gate.update(FULL, 0);
  gate.update({ ...FULL, pulseRate: null, breathingRate: null }, 2500);
  assert.equal(gate.update(FULL, 2600).ready, false);
  assert.equal(gate.update(FULL, 5500).ready, false);
  assert.equal(gate.update(FULL, 5600).ready, true);
});

test('ready latches through stepping out of frame during the take', () => {
  const gate = new RecordReadiness({ sustainMs: 1000 });
  gate.update(FULL, 0);
  assert.equal(gate.update(FULL, 1000).ready, true);
  const away = gate.update({ present: false, pulseRate: null, breathingRate: null }, 5000);
  assert.equal(away.ready, true);
  assert.deepEqual(away.missing, []);
});

test('a second face blocks readiness', () => {
  const gate = new RecordReadiness({ sustainMs: 0 });
  const snap = gate.update({ ...FULL, multipleFaces: true }, 0);
  assert.equal(snap.ready, false);
  assert.deepEqual(snap.missing, ['presence']);
});

test('reset clears the latch for a new session', () => {
  const gate = new RecordReadiness({ sustainMs: 0 });
  gate.update(FULL, 0);
  assert.equal(gate.update(FULL, 0).ready, true);
  gate.reset();
  assert.equal(gate.update({ present: false }, 100).ready, false);
});

test('implausible transient vitals do not count toward ready', () => {
  const gate = new RecordReadiness({ sustainMs: 0 });
  const snap = gate.update(
    { present: true, multipleFaces: false, pulseRate: null, breathingRate: 60 },
    0,
  );
  assert.equal(snap.ready, false);
  assert.deepEqual(snap.missing, ['vitals']);
  const snap2 = gate.update(
    { present: true, multipleFaces: false, pulseRate: 300, breathingRate: 2 },
    100,
  );
  assert.equal(snap2.ready, false);
});
