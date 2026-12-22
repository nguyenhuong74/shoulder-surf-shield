'use strict';

/**
 * Deterministic simulator that emits the same normalized signal shape as
 * the live SmartSpectra adapter, so the lock logic, UI and demo flow can
 * be exercised with no camera and no API key.
 *
 * It is clearly labeled "SIMULATOR" in the UI and is never used to claim
 * live measurement — the challenge demo video must use the real camera.
 */

class Simulator {
  constructor() {
    this.present = true;
    this.multipleFaces = false;
    this._blinkUntil = -Infinity;
    this._t0 = null;
  }

  leave() {
    this.present = false;
    this.multipleFaces = false;
  }

  return() {
    this.present = true;
    this.multipleFaces = false;
  }

  secondPersonArrives() {
    this.present = true;
    this.multipleFaces = true;
  }

  secondPersonLeaves() {
    this.multipleFaces = false;
  }

  blink(now) {
    // A real blink shows up as detected=true for a few consecutive
    // metric packets (~150-250 ms). Mirror that burst shape.
    this._blinkUntil = now + 200;
  }

  sample(now) {
    if (this._t0 === null) this._t0 = now;
    const t = (now - this._t0) / 1000;
    const present = this.present;
    return {
      present,
      multipleFaces: this.multipleFaces,
      blinking: present && now < this._blinkUntil,
      // Plausible resting values with slow drift; display only.
      pulseRate: present ? Math.round(72 + 4 * Math.sin(t / 9)) : null,
      breathingRate: present ? Math.round(14 + 2 * Math.sin(t / 13)) : null,
      source: 'simulator',
    };
  }
}

/**
 * Scripted timeline for headless replay (scripts/simulate.js) and tests.
 * Each step: [atMs, action]. Actions map to Simulator methods; 'blink'
 * takes the current time.
 */
const SCRIPT = [
  [0, 'return'],
  [3000, 'leave'], // owner walks away -> shield locks after grace
  [7000, 'return'], // owner comes back, still locked
  [8000, 'blink'], // blink 1 of 2
  [9000, 'blink'], // blink 2 of 2 -> unlock
  [12000, 'secondPersonArrives'], // someone leans in -> locks
  [14000, 'secondPersonLeaves'],
  [15000, 'blink'],
  [16000, 'blink'], // -> unlock again
  [19000, 'leave'],
  [23000, 'return'],
  [24000, 'blink'], // only one blink, then walks off again
  [26000, 'leave'], // blink progress must reset, stays locked
];

module.exports = { Simulator, SCRIPT };
