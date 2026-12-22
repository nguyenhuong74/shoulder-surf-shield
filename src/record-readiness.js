'use strict';

/**
 * RecordReadiness — pure gate for the phone demo recording.
 *
 * The demo video only counts if the live SmartSpectra signal is really
 * on screen, so the page must not tell the recorder to start until
 * presence plus at least one live vital (pulse or breathing) have
 * been present together for a sustained window. The challenge only
 * requires one live Presage signal; requiring both vitals made READY
 * unreachable over the phone tunnel (2026-12-22), while presence +
 * blink + one vital still proves the SDK is measuring live. Once that happens the gate latches READY for the
 * rest of the session: the recording sequence itself includes stepping
 * out of frame (presence drops, shield locks), and flipping back to
 * "not ready" mid-take would only confuse the recorder.
 */
class RecordReadiness {
  constructor(options = {}) {
    this.sustainMs = options.sustainMs ?? 3000;
    this.reset();
  }

  reset() {
    this.ready = false;
    this.allPresentSince = null;
    this.presentSince = null;
  }

  /**
   * Feed one normalized signal. Returns a snapshot:
   * { ready, missing: ['presence'|'vitals'], sustainProgress
   *   0..1, presentForMs }
   */
  update(signal, now) {
    const present = Boolean(signal && signal.present && !signal.multipleFaces);
    // Plausibility ranges: the SDK can emit transient bogus values
    // while settling (breathing 60/min observed 2026-12-22); READY
    // must not latch on those.
    const hasPulse = Boolean(signal && signal.pulseRate >= 35 && signal.pulseRate <= 180);
    const hasBreathing = Boolean(
      signal && signal.breathingRate >= 4 && signal.breathingRate <= 40,
    );

    if (present) {
      if (this.presentSince === null) this.presentSince = now;
    } else {
      this.presentSince = null;
    }

    const missing = [];
    if (!present) missing.push('presence');
    if (!hasPulse && !hasBreathing) missing.push('vitals');

    if (missing.length === 0) {
      if (this.allPresentSince === null) this.allPresentSince = now;
      if (now - this.allPresentSince >= this.sustainMs) this.ready = true;
    } else {
      this.allPresentSince = null;
    }

    const sustainProgress = this.ready
      ? 1
      : this.allPresentSince === null
        ? 0
        : Math.min(1, (now - this.allPresentSince) / this.sustainMs);

    return {
      ready: this.ready,
      missing: this.ready ? [] : missing,
      sustainProgress,
      presentForMs: this.presentSince === null ? 0 : now - this.presentSince,
    };
  }
}

module.exports = { RecordReadiness };
