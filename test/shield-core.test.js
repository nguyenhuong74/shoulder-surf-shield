'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ShieldCore } = require('../src/shield-core');
const { Simulator, SCRIPT } = require('../src/simulator');

const present = { present: true, multipleFaces: false, blinking: false };
const absent = { present: false, multipleFaces: false, blinking: false };
const blinkSample = { present: true, multipleFaces: false, blinking: true };

function feed(core, signal, fromMs, toMs, stepMs = 100) {
  const events = [];
  for (let t = fromMs; t <= toMs; t += stepMs) events.push(...core.update(signal, t));
  return events;
}

test('locks after the owner is absent past the grace period', () => {
  const core = new ShieldCore();
  feed(core, present, 0, 1000);
  const events = feed(core, absent, 1100, 3000);
  assert.equal(core.state, 'locked');
  assert.equal(core.lockReason, 'absent');
  assert.equal(events.filter((e) => e.type === 'locked').length, 1);
});

test('brief look-away inside the grace period does not lock', () => {
  const core = new ShieldCore();
  feed(core, present, 0, 1000);
  feed(core, absent, 1100, 1900); // 800 ms < 1200 ms grace
  feed(core, present, 2000, 3000);
  assert.equal(core.state, 'unlocked');
});

test('two deliberate blinks after returning unlock; one does not', () => {
  const core = new ShieldCore();
  core.lock(0, 'absent');
  feed(core, present, 1000, 1500);
  core.update(blinkSample, 2000);
  core.update(present, 2300);
  assert.equal(core.state, 'locked');
  assert.equal(core.blinkCount, 1);
  core.update(blinkSample, 3000);
  assert.equal(core.state, 'unlocked');
});

test('a blink burst (many detected samples) counts as one blink', () => {
  const core = new ShieldCore();
  core.lock(0, 'absent');
  feed(core, blinkSample, 1000, 1400, 50); // one long detected burst
  assert.equal(core.blinkCount, 1);
  assert.equal(core.state, 'locked');
});

test('blinks while unlocked are ignored (natural blinking)', () => {
  const core = new ShieldCore();
  for (const t of [1000, 2000, 3000, 4000]) {
    core.update(blinkSample, t);
    core.update(present, t + 300);
  }
  assert.equal(core.state, 'unlocked');
  assert.equal(core.blinkCount, 0);
});

test('leaving again resets blink progress', () => {
  const core = new ShieldCore();
  core.lock(0, 'absent');
  feed(core, present, 1000, 1200);
  core.update(blinkSample, 2000);
  assert.equal(core.blinkCount, 1);
  core.update(absent, 3000);
  assert.equal(core.blinkCount, 0);
  assert.equal(core.state, 'locked');
});

test('blink window expiry resets progress', () => {
  const core = new ShieldCore();
  core.lock(0, 'absent');
  core.update(blinkSample, 1000);
  feed(core, present, 1500, 6000); // > 4000 ms window
  assert.equal(core.blinkCount, 0);
  core.update(blinkSample, 7000);
  assert.equal(core.state, 'locked'); // that was blink 1 of a fresh pair
});

test('a second face locks the shield even while the owner is present', () => {
  const core = new ShieldCore();
  feed(core, present, 0, 1000);
  const two = { present: true, multipleFaces: true, blinking: false };
  feed(core, two, 1100, 2000);
  assert.equal(core.state, 'locked');
  assert.equal(core.lockReason, 'second-face');
});

test('blinks do not unlock while a second face is still present', () => {
  const core = new ShieldCore();
  core.lock(0, 'second-face');
  const twoBlink = { present: true, multipleFaces: true, blinking: true };
  core.update(twoBlink, 1000);
  core.update({ ...twoBlink, blinking: false }, 1400);
  core.update(twoBlink, 2000);
  assert.equal(core.state, 'locked');
  assert.equal(core.blinkCount, 0);
});

test('scripted simulator timeline produces the expected transitions', () => {
  const core = new ShieldCore();
  const sim = new Simulator();
  const transitions = [];
  core.onTransition((e) => transitions.push(`${e.type}@${e.at}`));

  let step = 0;
  for (let t = 0; t <= 28000; t += 50) {
    while (step < SCRIPT.length && SCRIPT[step][0] <= t) {
      const action = SCRIPT[step][1];
      if (action === 'blink') sim.blink(t);
      else sim[action]();
      step += 1;
    }
    core.update(sim.sample(t), t);
  }

  const kinds = transitions.map((s) => s.split('@')[0]);
  assert.deepEqual(kinds, [
    'locked', // walked away
    'blink',
    'blink',
    'unlocked', // blinked back in
    'locked', // second person leaned in
    'blink',
    'blink',
    'unlocked',
    'locked', // walked away again
    'blink', // one blink only…
    'blink-progress-reset', // …then left: progress wiped, stays locked
  ]);
  assert.equal(core.state, 'locked');
});
