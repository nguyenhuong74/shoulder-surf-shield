'use strict';

/**
 * Shoulder-Surf Shield — presence lock state machine.
 *
 * Pure logic, no DOM, no SDK. Both the live SmartSpectra adapter and the
 * built-in simulator feed it the same normalized signal shape:
 *
 *   {
 *     present: boolean,        // a face is in frame (validation kOk / metrics flowing)
 *     multipleFaces: boolean,  // validation kMultipleFacesFound
 *     blinking: boolean,       // latest face.blinking detected flag
 *     pulseRate: number|null,  // bpm, display only
 *     breathingRate: number|null,
 *   }
 *
 * States: 'unlocked' | 'locked'
 *  - unlocked + face gone for >= absentGraceMs        -> locked (blur)
 *  - unlocked + a second face for >= secondFaceMs     -> locked (blur)
 *  - locked + face back + `blinksToUnlock` deliberate blinks
 *    (rising edges, debounced) inside blinkWindowMs   -> unlocked
 *  - locked + face gone again                         -> blink progress resets
 *
 * Natural blinks while unlocked are ignored on purpose: blinking is only
 * read as an unlock gesture while the shield is locked.
 */

const DEFAULTS = {
  absentGraceMs: 1200, // brief look-aways / detection flicker don't lock
  secondFaceMs: 600, // a second person leaning in locks faster
  blinksToUnlock: 2,
  blinkWindowMs: 4000, // both blinks must land inside this window
  blinkDebounceMs: 400, // one blink = a burst of detected samples
};

class ShieldCore {
  constructor(options = {}) {
    this.cfg = { ...DEFAULTS, ...options };
    this.state = 'unlocked';
    this.lockReason = null; // 'absent' | 'second-face' | 'manual'
    this.present = false;
    this.multipleFaces = false;
    this.blinkCount = 0;
    this._absentSince = null;
    this._secondFaceSince = null;
    this._blinkWindowStart = null;
    this._lastBlinkEdgeAt = -Infinity;
    this._wasBlinking = false;
    this._listeners = [];
  }

  onTransition(fn) {
    this._listeners.push(fn);
    return this;
  }

  _emit(type, now, detail = {}) {
    const event = { type, at: now, state: this.state, ...detail };
    for (const fn of this._listeners) fn(event);
    return event;
  }

  lock(now, reason = 'manual') {
    if (this.state === 'locked') return null;
    this.state = 'locked';
    this.lockReason = reason;
    this.blinkCount = 0;
    this._blinkWindowStart = null;
    return this._emit('locked', now, { reason });
  }

  unlock(now, via = 'blink') {
    if (this.state === 'unlocked') return null;
    this.state = 'unlocked';
    this.lockReason = null;
    this.blinkCount = 0;
    this._blinkWindowStart = null;
    this._absentSince = null;
    this._secondFaceSince = null;
    return this._emit('unlocked', now, { via });
  }

  /**
   * Feed one normalized signal sample. `now` is a millisecond timestamp
   * (Date.now() in the app, synthetic time in tests/simulator).
   * Returns the list of transition events produced by this sample.
   */
  update(signal, now) {
    const events = [];
    const present = Boolean(signal.present);
    const multiple = Boolean(signal.multipleFaces);
    this.present = present;
    this.multipleFaces = multiple;

    if (this.state === 'unlocked') {
      if (multiple) {
        if (this._secondFaceSince === null) this._secondFaceSince = now;
        if (now - this._secondFaceSince >= this.cfg.secondFaceMs) {
          events.push(this.lock(now, 'second-face'));
        }
      } else {
        this._secondFaceSince = null;
      }

      if (this.state === 'unlocked') {
        if (!present) {
          if (this._absentSince === null) this._absentSince = now;
          if (now - this._absentSince >= this.cfg.absentGraceMs) {
            events.push(this.lock(now, 'absent'));
          }
        } else {
          this._absentSince = null;
        }
      }
    } else {
      // locked
      if (!present) {
        if (this.blinkCount > 0) {
          this.blinkCount = 0;
          this._blinkWindowStart = null;
          events.push(this._emit('blink-progress-reset', now));
        }
      } else if (
        this._blinkWindowStart !== null &&
        now - this._blinkWindowStart > this.cfg.blinkWindowMs
      ) {
        this.blinkCount = 0;
        this._blinkWindowStart = null;
        events.push(this._emit('blink-progress-reset', now, { reason: 'window-expired' }));
      }
    }

    // Blink rising-edge detection (debounced). Only counts while locked
    // and present — a blink nobody is there to make unlocks nothing.
    const blinking = Boolean(signal.blinking);
    if (blinking && !this._wasBlinking) {
      if (now - this._lastBlinkEdgeAt >= this.cfg.blinkDebounceMs) {
        this._lastBlinkEdgeAt = now;
        if (this.state === 'locked' && present && !multiple) {
          if (this.blinkCount === 0) this._blinkWindowStart = now;
          this.blinkCount += 1;
          events.push(
            this._emit('blink', now, {
              count: this.blinkCount,
              needed: this.cfg.blinksToUnlock,
            }),
          );
          if (this.blinkCount >= this.cfg.blinksToUnlock) {
            events.push(this.unlock(now, 'blink'));
          }
        }
      }
    }
    this._wasBlinking = blinking;

    return events.filter(Boolean);
  }

  snapshot() {
    return {
      state: this.state,
      lockReason: this.lockReason,
      present: this.present,
      multipleFaces: this.multipleFaces,
      blinkCount: this.blinkCount,
      blinksToUnlock: this.cfg.blinksToUnlock,
    };
  }
}

module.exports = { ShieldCore, DEFAULTS };
