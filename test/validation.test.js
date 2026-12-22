'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyValidation, PresenceTracker } = require('../src/validation');

test('kOk is present and valid', () => {
  assert.deepEqual(classifyValidation(0), {
    present: true, multipleFaces: false, valid: true, zone: 'ok',
  });
});

test('kNoFaceFound is absent immediately', () => {
  const t = new PresenceTracker();
  t.update(0, 0);
  assert.equal(t.update(1, 100).present, false);
});

test('kMultipleFacesFound flags second person', () => {
  const t = new PresenceTracker();
  const s = t.update(2, 0);
  assert.equal(s.present, true);
  assert.equal(s.multipleFaces, true);
});

test('out-of-zone codes become absent only after hysteresis', () => {
  for (const code of [3, 4, 13, 14, 15, 16, 17]) {
    const t = new PresenceTracker({ outOfZoneMs: 800 });
    t.update(0, 0);
    assert.equal(t.update(code, 100).present, true, `code ${code} brief lean keeps presence`);
    assert.equal(t.update(code, 899).present, true, `code ${code} inside window`);
    assert.equal(t.update(code, 900).present, false, `code ${code} sustained is absent`);
  }
});

test('returning to kOk restores presence at once and resets hysteresis', () => {
  const t = new PresenceTracker({ outOfZoneMs: 800 });
  t.update(0, 0);
  t.update(16, 100);
  assert.equal(t.update(16, 1000).present, false);
  assert.equal(t.update(0, 1100).present, true);
  // A new brief lean starts a fresh window.
  assert.equal(t.update(16, 1200).present, true);
  assert.equal(t.update(16, 1900).present, true);
  assert.equal(t.update(16, 2000).present, false);
});

test('quality and chest codes keep presence but are not valid', () => {
  for (const code of [5, 6, 7, 10, 11, 12]) {
    const c = classifyValidation(code);
    assert.equal(c.present, true, `code ${code}`);
    assert.equal(c.valid, false, `code ${code}`);
  }
});

test('unknown codes fail closed', () => {
  assert.equal(classifyValidation(99).present, false);
  const t = new PresenceTracker();
  t.update(0, 0);
  assert.equal(t.update(99, 100).present, false);
});

test('hint falls back to built-in text, SDK hint wins', () => {
  const t = new PresenceTracker();
  assert.match(t.update(16, 0).hint, /too low/i);
  assert.equal(t.update(16, 100, 'SDK says move up').hint, 'SDK says move up');
});

test('face metrics going stale overrides a stuck quality code', () => {
  const t = new PresenceTracker({ faceStaleMs: 1200 });
  t.update(0, 0);
  t.faceSeen(100);
  // SDK sticks on kFrameRateTooLow after the person leaves.
  assert.equal(t.update(11, 500).present, true);
  assert.equal(t.snapshot(1300).present, true, 'face sample 1.2s old still present');
  const gone = t.snapshot(1301);
  assert.equal(gone.present, false);
  assert.equal(gone.zone, 'absent');
  // Returning: a fresh face sample restores presence at once.
  t.faceSeen(5000);
  assert.equal(t.snapshot(5000).present, true);
});

test('before first face sample, validation alone decides (warm-up)', () => {
  const t = new PresenceTracker();
  assert.equal(t.update(0, 0).present, true);
  assert.equal(t.snapshot(10000).present, true);
});
