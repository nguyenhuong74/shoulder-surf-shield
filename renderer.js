'use strict';

/**
 * Shoulder-Surf Shield renderer.
 *
 * Two signal sources feed the same ShieldCore state machine:
 *  1. Live: @smartspectra/node-sdk/renderer (camera acquired by the SDK,
 *     metrics computed on-device by the native runtime in main).
 *  2. Simulator: deterministic synthetic signals, no camera, no key.
 *     Always labeled SIMULATOR in the UI.
 *
 * Live signal mapping (per official Node.js docs / API reference):
 *  - presence: 'validationStatus' event, mapped by src/validation.js.
 *    kOk = present and measurement-ready; out-of-zone codes (face too
 *    low/high/not centered/turned away) count as absent after a short
 *    hysteresis so stepping out of the valid zone locks the shield;
 *    quality codes (too dark/bright, chest not visible, ...) keep
 *    presence with a hint shown. Metrics packets never force
 *    presence — they keep flowing after the person leaves.
 *  - blink: metrics.face.blinking[].detected (MetricType.BLINKING)
 *  - pulse: metrics.cardio.pulseRate[].value (MetricType.PULSE_RATE)
 *  - breathing: metrics.breathing.rate[].value (MetricType.BREATHING_RATE)
 *  - metrics packets stopping entirely (camera covered/unplugged) for
 *    > 2.5 s is also treated as absence.
 */

const { SmartSpectraSDK, MetricType } = require('@smartspectra/node-sdk/renderer');
const { PresenceTracker } = require('./src/validation');
const { decodeMetrics } = require('@smartspectra/node-sdk/messages');
const { ShieldCore } = require('./src/shield-core');
const { Simulator } = require('./src/simulator');

const $ = (id) => document.getElementById(id);
const els = {
  note: $('secret-note'),
  blur: $('blur-overlay'),
  lockTitle: $('lock-title'),
  lockHint: $('lock-hint'),
  blinkDots: $('blink-dots'),
  status: $('status-badge'),
  presence: $('presence-value'),
  pulse: $('pulse-value'),
  breathing: $('breathing-value'),
  hint: $('validation-hint'),
  video: $('camera-preview'),
  consent: $('consent'),
  apiKey: $('api-key'),
  startCamera: $('start-camera'),
  stopCamera: $('stop-camera'),
  startSim: $('start-simulator'),
  simPanel: $('simulator-panel'),
  log: $('event-log'),
  sourceBadge: $('source-badge'),
};

const core = new ShieldCore();
const sim = new Simulator();

let mode = 'idle'; // 'idle' | 'live' | 'simulator'
let sdk = null;
let tickTimer = null;
let retriedWithoutPulse = false;

// Latest normalized live signal.
const presence = new PresenceTracker();
const live = {
  present: false,
  multipleFaces: false,
  valid: false,
  blinking: false,
  blinkAt: 0,
  pulseRate: null,
  pulseAt: 0,
  breathingRate: null,
  breathingAt: 0,
  lastPacketAt: 0,
  validationHint: '',
};

function log(message) {
  const li = document.createElement('li');
  const time = new Date().toLocaleTimeString();
  li.textContent = `${time}  ${message}`;
  els.log.prepend(li);
  while (els.log.children.length > 40) els.log.lastChild.remove();
}

function render(signal) {
  const snap = core.snapshot();
  const locked = snap.state === 'locked';
  els.blur.classList.toggle('visible', locked);
  els.note.disabled = locked;
  els.status.textContent = locked ? 'LOCKED' : 'UNLOCKED';
  els.status.className = `badge ${locked ? 'locked' : 'unlocked'}`;

  if (locked) {
    els.lockTitle.textContent =
      snap.lockReason === 'second-face'
        ? 'Second person detected'
        : snap.lockReason === 'manual'
          ? 'Locked manually'
          : 'You stepped away';
    els.lockHint.textContent = snap.present
      ? `Blink ${snap.blinksToUnlock} times to unlock`
      : 'Come back into frame, then blink twice to unlock';
    els.blinkDots.textContent =
      '●'.repeat(snap.blinkCount) + '○'.repeat(Math.max(0, snap.blinksToUnlock - snap.blinkCount));
  }

  els.presence.textContent =
    mode === 'idle'
      ? '—'
      : signal.multipleFaces
        ? '2+ faces'
        : signal.present
          ? 'present'
          : 'absent';
  els.pulse.textContent = signal.pulseRate ? `${Math.round(signal.pulseRate)} bpm` : '—';
  els.breathing.textContent = signal.breathingRate
    ? `${Math.round(signal.breathingRate)} /min`
    : '—';
  els.hint.textContent = live.validationHint || '';
}

core.onTransition((e) => {
  if (e.type === 'locked') log(`Shield locked (${e.reason}). Secret note blurred.`);
  if (e.type === 'unlocked') log(`Shield unlocked via ${e.via}.`);
  if (e.type === 'blink') log(`Blink ${e.count}/${e.needed} registered.`);
  if (e.type === 'blink-progress-reset') log('Blink progress reset.');
});

function feed(signal, now) {
  core.update(signal, now);
  render(signal);
}

function startTicking(getSignal) {
  stopTicking();
  tickTimer = setInterval(() => feed(getSignal(Date.now()), Date.now()), 100);
}

function stopTicking() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = null;
}

/* ---------------- Simulator mode ---------------- */

function startSimulator() {
  stopLive();
  mode = 'simulator';
  els.sourceBadge.textContent = 'SIMULATOR — no camera, no live measurement';
  els.sourceBadge.className = 'badge simulator';
  els.simPanel.classList.remove('hidden');
  sim.return();
  log('Simulator started. Use the buttons to leave, return, blink, or bring a second person.');
  startTicking((now) => sim.sample(now));
}

function stopSimulator() {
  if (mode === 'simulator') mode = 'idle';
  els.simPanel.classList.add('hidden');
}

/* ---------------- Live SmartSpectra mode ---------------- */

function requestedMetrics(withPulse) {
  const metrics = [MetricType.CHEST_BREATHING, MetricType.BREATHING_RATE, MetricType.BLINKING];
  if (withPulse) metrics.push(MetricType.PULSE_RATE);
  return metrics;
}

async function startLive(withPulse = true) {
  const apiKey = els.apiKey.value.trim();
  if (!apiKey) {
    log('Enter your SmartSpectra API key first (from physiology.presagetech.com), or use the simulator.');
    return;
  }
  if (!els.consent.checked) {
    log('Please tick the consent box before starting the camera.');
    return;
  }

  stopSimulator();
  mode = 'live';
  els.sourceBadge.textContent = 'LIVE — SmartSpectra SDK, on-device processing';
  els.sourceBadge.className = 'badge live';
  els.startCamera.disabled = true;
  els.stopCamera.disabled = false;
  presence.reset();
  live.present = false;
  live.multipleFaces = false;
  live.valid = false;
  live.lastPacketAt = Date.now();
  live.validationHint = 'Starting camera…';

  sdk = new SmartSpectraSDK({
    apiKey,
    requestedMetrics: requestedMetrics(withPulse),
    enableTelemetry: false, // opt out of session-summary telemetry
  });

  sdk.on('streamAvailable', (stream) => {
    els.video.srcObject = stream;
    els.video.classList.remove('hidden');
  });

  sdk.on('validationStatus', (code, _ts, hint) => {
    live.lastPacketAt = Date.now();
    const snap = presence.update(code, Date.now(), hint);
    live.present = snap.present;
    live.multipleFaces = snap.multipleFaces;
    live.valid = snap.valid;
    live.validationHint = snap.hint;
  });

  sdk.on('metrics', (buf) => {
    live.lastPacketAt = Date.now();
    let metrics;
    try {
      metrics = decodeMetrics(buf);
    } catch {
      return;
    }
    if (!metrics || typeof metrics !== 'object') return;
    const breathing = metrics.breathing?.rate?.at(-1)?.value;
    const pulse = metrics.cardio?.pulseRate?.at(-1)?.value;
    const blinking = metrics.face?.blinking?.at(-1)?.detected;
    if (metrics.face?.blinking?.length || metrics.face?.landmarks?.length) {
      presence.faceSeen(Date.now());
    }
    if (typeof breathing === 'number' && breathing > 0) {
      live.breathingRate = breathing;
      live.breathingAt = Date.now();
    }
    if (typeof pulse === 'number' && pulse > 0) {
      live.pulseRate = pulse;
      live.pulseAt = Date.now();
    }
    if (typeof blinking === 'boolean') {
      live.blinking = blinking;
      if (blinking) live.blinkAt = Date.now();
    }
    // Metrics packets must not force presence: they keep flowing
    // after the person leaves. Presence is validationStatus only.
  });

  sdk.on('error', (code, message, retryable) => {
    log(`SmartSpectra error ${code}: ${message}${retryable ? ' (retryable)' : ''}`);
    // Some API keys are not provisioned for cardio outputs; pulse is
    // display-only here, so retry once without it instead of failing.
    if (withPulse && !retriedWithoutPulse && (code === 13 || /cardio|device keys/i.test(message))) {
      retriedWithoutPulse = true;
      log('Retrying without pulse rate (key may not include cardio metrics). Breathing + blink still prove presence.');
      stopLive().then(() => startLive(false));
      return;
    }
    if (code === 2) log('Authentication failed — check the API key.');
    if (code === 5) log('Network error — the SDK validates the key online; check connectivity.');
    if (code === 4) log('Credits exhausted on this API key.');
  });

  startTicking((now) => {
    const packetsStale = now - live.lastPacketAt > 2500;
    const snap = presence.snapshot(now);
    return {
      present: snap.present && !packetsStale,
      multipleFaces: snap.multipleFaces && !packetsStale,
      // Expire a stuck "blinking" flag so the next blink can edge-trigger.
      blinking: live.blinking && now - live.blinkAt < 400,
      valid: snap.valid && !packetsStale,
      pulseRate: !packetsStale && now - live.pulseAt < 15000 ? live.pulseRate : null,
      breathingRate: !packetsStale && now - live.breathingAt < 15000 ? live.breathingRate : null,
    };
  });

  try {
    await sdk.start(); // SDK acquires the front camera, emits streamAvailable
    log('Camera live. Step out of frame to watch the shield lock; return and blink twice to unlock.');
  } catch (err) {
    log(`Could not start SmartSpectra: ${err.message || err}`);
    await stopLive();
  }
}

async function stopLive() {
  stopTicking();
  if (sdk) {
    try {
      await sdk.stop();
    } catch {
      /* already stopped */
    }
    sdk.destroy();
    sdk = null;
  }
  els.video.srcObject = null;
  els.video.classList.add('hidden');
  els.startCamera.disabled = false;
  els.stopCamera.disabled = true;
  if (mode === 'live') mode = 'idle';
  live.present = false;
  live.multipleFaces = false;
  live.pulseRate = null;
  live.breathingRate = null;
  live.validationHint = '';
  render({ present: false, multipleFaces: false, pulseRate: null, breathingRate: null });
}

/* ---------------- UI wiring ---------------- */

els.startCamera.addEventListener('click', () => {
  retriedWithoutPulse = false;
  startLive(true);
});
els.stopCamera.addEventListener('click', async () => {
  await stopLive();
  log('Camera stopped. No video was recorded or stored.');
});
els.startSim.addEventListener('click', startSimulator);

$('sim-leave').addEventListener('click', () => sim.leave());
$('sim-return').addEventListener('click', () => sim.return());
$('sim-blink').addEventListener('click', () => sim.blink(Date.now()));
$('sim-second').addEventListener('click', () => sim.secondPersonArrives());
$('sim-second-leave').addEventListener('click', () => sim.secondPersonLeaves());

$('lock-now').addEventListener('click', () => {
  core.lock(Date.now(), 'manual');
  render(core.snapshot());
});
// Accessibility fallback: blink control is not usable by everyone.
$('unlock-manual').addEventListener('click', () => {
  core.unlock(Date.now(), 'manual button');
  render(core.snapshot());
});

// Prefill from SMARTSPECTRA_API_KEY env if the user launched with it.
if (window.shieldEnv?.apiKeyFromEnv) {
  els.apiKey.value = window.shieldEnv.apiKeyFromEnv;
  log('API key loaded from SMARTSPECTRA_API_KEY environment variable (not stored).');
}
if (window.shieldEnv?.simulatorByDefault) startSimulator();

render({ present: false, multipleFaces: false, pulseRate: null, breathingRate: null });
log('Ready. Start the camera with your API key, or try the simulator first.');
