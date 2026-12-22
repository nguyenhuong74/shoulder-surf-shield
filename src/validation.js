'use strict';

/**
 * Validation-status mapping shared by the Electron renderer and the
 * phone-demo server.
 *
 * The SDK 'validationStatus' event reports measurement readiness, not
 * just face presence. Codes (ValidationCode in @smartspectra/node-sdk):
 *   0 kOk                  face centered, measurement ready
 *   1 kNoFaceFound         nobody there
 *   2 kMultipleFacesFound  second person
 *   3 kFaceNotCentered     face outside the valid zone
 *   4 kFaceSizeOutOfRange  face outside the valid zone (deprecated)
 *   5 kTooDark             quality problem, face in position
 *   6 kTooBright           quality problem, face in position
 *   7 kChestNotVisible     face fine, chest out of frame
 *  10 kCameraTuning        transient, face in position
 *  11 kFrameRateTooLow     quality problem, face in position
 *  12 kExcessiveMotion     transient, face in position
 *  13 kFaceTooClose        face outside the valid zone
 *  14 kFaceTooFar          face outside the valid zone
 *  15 kFaceTooHigh         face outside the valid zone
 *  16 kFaceTooLow          face outside the valid zone
 *  17 kFaceNotForward      face turned away from the camera
 *
 * Shield semantics:
 *  - Out-of-zone codes mean the person is no longer sitting in front
 *    of the screen in a usable position (stepped away, slumped out of
 *    frame, turned away). They count as ABSENT so the shield locks.
 *    Before 2026-12-22 every non-kNoFaceFound code counted as present,
 *    and the metrics handler also forced present=true on every packet,
 *    so leaving the frame never locked the note.
 *  - Quality codes (dark/bright/tuning/motion/frame-rate) and
 *    kChestNotVisible keep presence: the person is there, only the
 *    vitals measurement is degraded. The READY gate, not the lock,
 *    is what waits for measurable conditions.
 *  - Unknown codes fail closed (absent): a shield that locks on an
 *    unrecognized state is safer than one that stays open.
 *
 * PresenceTracker adds hysteresis: an out-of-zone code must persist
 * for `outOfZoneMs` before presence drops, so a brief lean or a
 * flickering code while sitting normally does not start the lock
 * countdown. Returning to a present code restores presence at once.
 * kNoFaceFound and kMultipleFacesFound apply immediately (the shield
 * core's own grace periods still apply on top).
 *
 * Validation alone is not enough: once the SDK judges the frame rate
 * too low it sticks on kFrameRateTooLow and stops reporting
 * kNoFaceFound / out-of-zone codes altogether, even when the person
 * leaves (verified 2026-12-22, absent-probe). Face metrics are the
 * reliable absence signal in that state: face.blinking samples flow
 * ~20/s with a face in frame and stop within a second of leaving.
 * So after the first face sample, presence also requires a face
 * sample within `faceStaleMs`. Before the first sample (session
 * warm-up) validation alone decides, so startup does not lock.
 */

const OUT_OF_ZONE = new Set([3, 4, 13, 14, 15, 16, 17]);
const QUALITY = new Set([5, 6, 7, 10, 11, 12]);

const HINTS = {
  0: 'Framing good — hold still',
  1: 'No face in frame — sit in front of the camera',
  2: 'Second person in frame',
  3: 'Center your face in the oval',
  4: 'Move to arm’s length from the camera',
  5: 'Too dark — add light in front of your face',
  6: 'Too bright — reduce glare on your face',
  7: 'Show more of your chest and shoulders',
  10: 'Camera tuning…',
  11: 'Frame rate low — hold still, check connection',
  12: 'Hold still',
  13: 'Too close — sit farther back',
  14: 'Too far — sit closer',
  15: 'Face too high — lower the camera or sit lower',
  16: 'Face too low — raise the camera or sit higher',
  17: 'Face the camera straight on',
};

function classifyValidation(code) {
  if (code === 0) {
    return { present: true, multipleFaces: false, valid: true, zone: 'ok' };
  }
  if (code === 1) {
    return { present: false, multipleFaces: false, valid: false, zone: 'absent' };
  }
  if (code === 2) {
    return { present: true, multipleFaces: true, valid: false, zone: 'multiple' };
  }
  if (OUT_OF_ZONE.has(code)) {
    return { present: false, multipleFaces: false, valid: false, zone: 'out-of-zone' };
  }
  if (QUALITY.has(code)) {
    return { present: true, multipleFaces: false, valid: false, zone: 'quality' };
  }
  return { present: false, multipleFaces: false, valid: false, zone: 'unknown' };
}

class PresenceTracker {
  constructor(options = {}) {
    this.outOfZoneMs = options.outOfZoneMs ?? 800;
    this.faceStaleMs = options.faceStaleMs ?? 1200;
    this.reset();
  }

  reset() {
    this.present = false;
    this.multipleFaces = false;
    this.valid = false;
    this.code = null;
    this.zone = 'absent';
    this.hint = '';
    this._outSince = null;
    this._faceSeenAt = null;
  }

  /** Call when a metrics packet carries face samples. */
  faceSeen(now) {
    this._faceSeenAt = now;
  }

  /**
   * Feed one validationStatus event. Returns the smoothed
   * { present, multipleFaces, valid, code, zone, hint }.
   * `sdkHint` is the SDK's own hint string; ours is used when the
   * SDK sends none.
   */
  update(code, now, sdkHint) {
    const c = classifyValidation(code);
    this.code = code;
    this.zone = c.zone;
    this.valid = c.valid;
    this.hint = sdkHint || HINTS[code] || '';

    if (c.zone === 'out-of-zone') {
      if (this._outSince === null) this._outSince = now;
      if (now - this._outSince >= this.outOfZoneMs) {
        this.present = false;
        this.multipleFaces = false;
      }
      // Before the hysteresis window elapses, keep the previous
      // presence: a momentary lean is not stepping away.
    } else {
      this._outSince = null;
      this.present = c.present;
      this.multipleFaces = c.multipleFaces;
    }
    return this.snapshot(now);
  }

  snapshot(now = Date.now()) {
    const faceStale =
      this._faceSeenAt !== null && now - this._faceSeenAt > this.faceStaleMs;
    const present = this.present && !faceStale;
    return {
      present,
      multipleFaces: this.multipleFaces && present,
      valid: this.valid && present,
      code: this.code,
      zone: faceStale && this.present ? 'absent' : this.zone,
      hint: faceStale && this.present ? HINTS[1] : this.hint || '',
    };
  }
}

module.exports = { classifyValidation, PresenceTracker, HINTS };
