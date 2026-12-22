'use strict';

/**
 * Shoulder-Surf Shield — phone demo client.
 *
 * The shield state machine (window.ShieldCore, served from
 * src/shield-core.js) runs here in the phone browser. Signals come
 * from the demo server over WebSocket:
 *  - live mode: this page captures camera frames (getUserMedia),
 *    JPEG-encodes them on a canvas and streams them to the server,
 *    which runs the SmartSpectra SDK (useCustomInput + sendFrame)
 *    and streams normalized signals back. The API key never reaches
 *    this page.
 *  - simulator mode: synthetic signals from the server, labeled.
 */

const $ = (id) => document.getElementById(id);
const els = {
  note: $('secret-note'),
  blur: $('blur-overlay'),
  lockTitle: $('lock-title'),
  lockHint: $('lock-hint'),
  blinkDots: $('blink-dots'),
  status: $('status-badge'),
  source: $('source-badge'),
  presence: $('presence-value'),
  pulse: $('pulse-value'),
  breathing: $('breathing-value'),
  blink: $('blink-value'),
  hint: $('validation-hint'),
  video: $('camera-preview'),
  consent: $('consent'),
  startCamera: $('start-camera'),
  stopCamera: $('stop-camera'),
  cameraPanel: $('camera-panel'),
  simPanel: $('simulator-panel'),
  log: $('event-log'),
  frameWrap: $('frame-wrap'),
  lockRibbon: $('lock-ribbon'),
  framePlaceholder: $('frame-placeholder'),
  recordBanner: $('record-banner'),
  recordTitle: $('record-banner-title'),
  recordDetail: $('record-banner-detail'),
};

const core = new window.ShieldCore();
const readiness = new window.RecordReadiness();
let announcedReady = false;

const MISSING_LABEL = {
  presence: 'Presence = present (sit centered, face well lit)',
  vitals: 'Pulse or Breathing number (sit still, face lit, chest visible)',
};

function renderReadiness(signal) {
  if (mode === 'simulator') {
    els.recordBanner.className = 'record-banner waiting';
    els.recordTitle.textContent = 'SIMULATOR — not a real recording';
    els.recordDetail.textContent =
      'Synthetic signals only. The READY gate applies to the live phone demo.';
    return;
  }
  const snap = readiness.update(signal, Date.now());
  if (snap.ready) {
    els.recordBanner.className = 'record-banner ready';
    els.recordTitle.textContent = '✅ READY — start screen recording now';
    els.recordDetail.textContent =
      'One take: sit still 5s → step out of frame (note locks) → come back and blink twice (unlocks) → sit still 5s → stop recording.';
    if (!announcedReady) {
      announcedReady = true;
      log('READY: presence and a live vital on screen. Start screen recording.');
    }
    return;
  }
  els.recordBanner.className = 'record-banner waiting';
  if (snap.missing.length === 0) {
    els.recordTitle.textContent = '⏳ Almost — hold still…';
    els.recordDetail.textContent =
      'All signals are live; keep still a few seconds so the numbers settle.';
  } else {
    els.recordTitle.textContent = '⏳ Not ready to record yet';
    let detail = `Still waiting for: ${snap.missing.map((m) => MISSING_LABEL[m]).join(' · ')}.`;
    if (snap.presentForMs > 30000 && snap.missing.length > 0) {
      detail +=
        ' Over 30s with no vitals: add light on your face, show your chest, prop the phone still, and sit a little farther back.';
    }
    els.recordDetail.textContent = detail;
  }
}
let mode = 'idle'; // 'live' | 'simulator'
let stream = null;
let captureTimer = null;
let framesSent = 0;

function log(message) {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString()}  ${message}`;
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
  els.presence.textContent = signal.multipleFaces
    ? '2+ faces'
    : signal.present
      ? 'present'
      : 'absent';
  els.pulse.textContent = signal.pulseRate ? `${Math.round(signal.pulseRate)} bpm` : '—';
  els.breathing.textContent = signal.breathingRate
    ? `${Math.round(signal.breathingRate)} /min`
    : '—';
  els.blink.textContent = signal.blinking ? '😉 blinking' : '—';
  els.hint.textContent = signal.hint || '';
  els.hint.className = `frame-hint${signal.valid ? ' ok' : ''}`;
  els.frameWrap.className = `frame-wrap zone-${signal.zone || (signal.present ? 'quality' : 'absent')}`;
  els.lockRibbon.classList.toggle('hidden', !locked);
  renderReadiness(signal);
}

core.onTransition((e) => {
  if (e.type === 'locked') log(`Shield locked (${e.reason}). Secret note blurred.`);
  if (e.type === 'unlocked') log(`Shield unlocked via ${e.via}.`);
  if (e.type === 'blink') log(`Blink ${e.count}/${e.needed} registered.`);
  if (e.type === 'blink-progress-reset') log('Blink progress reset.');
});

/* ---------------- WebSocket ---------------- */

const token = new URLSearchParams(location.search).get('t') || '';
const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
const ws = new WebSocket(`${wsProto}//${location.host}/ws?t=${encodeURIComponent(token)}`);
ws.binaryType = 'arraybuffer';

ws.addEventListener('message', (event) => {
  let msg;
  try {
    msg = JSON.parse(event.data);
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    mode = msg.mode;
    if (mode === 'simulator') {
      els.source.textContent = 'SIMULATOR — no camera, no live measurement';
      els.source.className = 'badge simulator';
      els.simPanel.classList.remove('hidden');
      els.cameraPanel.classList.add('hidden');
      log('Simulator connected. Use the buttons to leave, return, blink.');
    } else {
      els.source.textContent = 'LIVE — SmartSpectra SDK on demo server';
      els.source.className = 'badge live';
      log('Connected. Tick consent, then start the camera.');
    }
  } else if (msg.type === 'signal') {
    core.update(msg.signal, Date.now());
    render(msg.signal);
  } else if (msg.type === 'started') {
    log('SmartSpectra session started on the server. Step out of frame to watch it lock.');
  } else if (msg.type === 'error') {
    log(msg.message);
  }
});
ws.addEventListener('close', () => {
  els.source.textContent = 'disconnected';
  log('Connection closed. Reload the demo link to reconnect.');
});

/* ---------------- Camera capture (live mode) ---------------- */

// 384x512 portrait JPEG. The phone is held portrait, so capture is
// portrait 3:4 with a center cover-crop: the previous 512x384
// landscape canvas stretched the portrait camera image, squashing
// the face and cropping the chest out of what the SDK received,
// while the preview (and the recorder) saw something else entirely
// (2026-12-22). Preview guides and capture now share one aspect:
// what you frame is what the SDK measures. The server paces frames
// into the SDK at a steady 30 fps, repeating the latest frame when
// the network delivers fewer.
const CAPTURE_W = 384;
const CAPTURE_H = 512;
const canvas = document.createElement('canvas');
canvas.width = CAPTURE_W;
canvas.height = CAPTURE_H;
const ctx = canvas.getContext('2d', { willReadFrequently: false });

async function startCamera() {
  if (!els.consent.checked) {
    log('Please tick the consent box before starting the camera.');
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    log('Camera API unavailable — this page must be opened over HTTPS.');
    return;
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: 'user',
        width: { ideal: 720 },
        height: { ideal: 960 },
        frameRate: { ideal: 30, min: 24 },
      },
      audio: false,
    });
  } catch (err) {
    log(`Camera permission failed: ${err.message || err}`);
    return;
  }
  els.video.srcObject = stream;
  els.video.classList.remove('hidden');
  els.framePlaceholder.classList.add('hidden');
  els.startCamera.disabled = true;
  els.stopCamera.disabled = false;
  framesSent = 0;
  ws.send(JSON.stringify({ type: 'start' }));

  let encoding = false;
  const sendFrame = () => {
    if (!stream) return;
    // Backpressure: drop frames instead of queueing stale ones, and
    // never pile up canvas encodes behind a slow toBlob.
    if (!encoding && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 96 * 1024) {
      encoding = true;
      const capturedAtUs = Math.round(performance.now() * 1000);
      // Center cover-crop to 3:4, preserving aspect (no stretch).
      const vw = els.video.videoWidth || CAPTURE_W;
      const vh = els.video.videoHeight || CAPTURE_H;
      const scale = Math.max(CAPTURE_W / vw, CAPTURE_H / vh);
      const sw = CAPTURE_W / scale;
      const sh = CAPTURE_H / scale;
      ctx.drawImage(els.video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, CAPTURE_W, CAPTURE_H);
      canvas.toBlob(
        async (blob) => {
          encoding = false;
          if (!blob || ws.readyState !== WebSocket.OPEN) return;
          const jpeg = new Uint8Array(await blob.arrayBuffer());
          const packet = new Uint8Array(12 + jpeg.length);
          packet.set([0x53, 0x53, 0x46, 0x31], 0); // "SSF1"
          const view = new DataView(packet.buffer);
          view.setUint16(4, CAPTURE_W, true);
          view.setUint16(6, CAPTURE_H, true);
          view.setUint32(8, capturedAtUs >>> 0, true);
          packet.set(jpeg, 12);
          ws.send(packet);
          framesSent += 1;
          if (framesSent === 1) log('Streaming camera frames to the demo server…');
        },
        'image/jpeg',
        0.72,
      );
    }
    captureTimer = setTimeout(sendFrame, 40); // ~25 fps capture; server paces SDK at 30
  };
  sendFrame();
}

function stopCamera() {
  if (captureTimer) clearTimeout(captureTimer);
  captureTimer = null;
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
    stream = null;
  }
  els.video.srcObject = null;
  els.video.classList.add('hidden');
  els.framePlaceholder.classList.remove('hidden');
  els.startCamera.disabled = false;
  els.stopCamera.disabled = true;
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stop' }));
  readiness.reset();
  announcedReady = false;
  renderReadiness({ present: false, multipleFaces: false });
  log('Camera stopped. No video was recorded or stored.');
}

els.startCamera.addEventListener('click', startCamera);
els.stopCamera.addEventListener('click', stopCamera);

document.querySelectorAll('[data-sim]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'sim', action: btn.dataset.sim }));
    }
  });
});

$('lock-now').addEventListener('click', () => {
  core.lock(Date.now(), 'manual');
  render({ present: core.present, multipleFaces: core.multipleFaces });
});
$('unlock-manual').addEventListener('click', () => {
  core.unlock(Date.now(), 'manual button');
  render({ present: core.present, multipleFaces: core.multipleFaces });
});

render({ present: false, multipleFaces: false });
