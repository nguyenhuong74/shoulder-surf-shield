'use strict';

/**
 * Shoulder-Surf Shield — phone-camera demo server.
 *
 * Why this exists: the demo is recorded on a phone (no laptop webcam).
 * The SmartSpectra Node SDK has no browser build, so the phone browser
 * captures camera frames and streams them over a WebSocket to this
 * server, which runs @smartspectra/node-sdk server-side via
 * useCustomInput() + sendFrame() and streams normalized signals back.
 * The shield state machine itself runs in the phone browser
 * (src/shield-core.js, same code as the Electron build).
 *
 * Privacy / security posture (demo only):
 *  - API key lives only here, from SMARTSPECTRA_API_KEY. It is never
 *    sent to the browser.
 *  - Access requires a one-time token in the URL (?t=...). The token is
 *    generated at startup unless DEMO_TOKEN is set. One active session
 *    at a time, so a leaked link cannot burn API credits in parallel.
 *  - Frames are decoded and handed to the SDK in memory only. Nothing
 *    is written to disk, logged, or retained after sendFrame returns.
 *  - SDK telemetry is disabled (enableTelemetry: false).
 *  - The server exits on its own after DEMO_TTL_MINUTES (default 60).
 *    Run it only for the demo recording, then stop it.
 *
 * Modes:
 *  - live (default when SMARTSPECTRA_API_KEY is set): real SDK session.
 *  - simulator (SHIELD_SIMULATOR=1, or no key): synthetic signals over
 *    the same WebSocket protocol, clearly labeled. For testing the
 *    phone UI and the lock flow without a key or camera.
 *
 * Frame protocol (browser -> server, binary):
 *   bytes 0-3   magic "SSF1"
 *   bytes 4-5   width  (uint16 LE) of the decoded frame
 *   bytes 6-7   height (uint16 LE)
 *   bytes 8-11  capture timestamp, microseconds (uint32 LE, wraps ~71min)
 *   bytes 12..  JPEG payload (server decodes to RGBA for sendFrame)
 * JPEG keeps phone uplink feasible (~30-60 KB/frame at 640x480 vs
 * 1.2 MB raw RGBA); the SDK still receives raw RGBA pixels.
 *
 * Signal protocol (server -> browser, JSON text):
 *   { type: 'signal', signal: { present, multipleFaces, blinking,
 *                               pulseRate, breathingRate, hint } }
 * Control (browser -> server, JSON text):
 *   { type: 'start' } / { type: 'stop' }
 *   { type: 'sim', action: 'leave'|'return'|'blink'|
 *                          'secondPersonArrives'|'secondPersonLeaves' }
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const { Simulator } = require('../src/simulator');
const { PresenceTracker } = require('../src/validation');

const ROOT = path.join(__dirname, '..');
const FRAME_MAGIC = 'SSF1';
const HEADER_BYTES = 12;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const TIMESTAMP_GAP_US = 2_000_000; // SDK rejects gaps > 2 s (kTimestampGap)

function parseFrameHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_BYTES) return null;
  if (buf.toString('ascii', 0, 4) !== FRAME_MAGIC) return null;
  const width = buf.readUInt16LE(4);
  const height = buf.readUInt16LE(6);
  const timestampUs = buf.readUInt32LE(8);
  if (width === 0 || height === 0 || width > 4096 || height > 4096) return null;
  return { width, height, timestampUs, jpeg: buf.subarray(HEADER_BYTES) };
}

/**
 * Rebase client capture timestamps onto one strictly increasing
 * timeline for the SDK. Returns { timestampUs, gap } where gap=true
 * means the stream paused > 2 s and the SDK session must restart
 * (docs: stop/start begins a fresh timeline after an interruption).
 */
class TimestampRebaser {
  constructor() {
    this._offset = null;
    this._lastClientUs = null;
    this._lastOutUs = 0;
  }

  reset() {
    this._offset = null;
    this._lastClientUs = null;
    this._lastOutUs = 0;
  }

  next(clientUs) {
    // uint32 wrap: treat a large backward jump as wrap, not a pause.
    let unwrapped = clientUs;
    if (this._lastClientUs !== null && clientUs < this._lastClientUs - 2 ** 31) {
      unwrapped = clientUs + 2 ** 32;
    }
    if (this._offset === null) {
      this._offset = 1_000_000 - unwrapped; // start timeline at 1 s
      this._lastClientUs = unwrapped;
      this._lastOutUs = unwrapped + this._offset;
      return { timestampUs: this._lastOutUs, gap: false };
    }
    const gap = unwrapped - this._lastClientUs > TIMESTAMP_GAP_US;
    this._lastClientUs = unwrapped;
    let out = unwrapped + this._offset;
    if (out <= this._lastOutUs) out = this._lastOutUs + 1; // strictly increasing
    this._lastOutUs = out;
    return { timestampUs: out, gap };
  }
}

function createDemoServer(options = {}) {
  const apiKey = options.apiKey ?? process.env.SMARTSPECTRA_API_KEY ?? '';
  const simulatorMode =
    options.simulator ?? (process.env.SHIELD_SIMULATOR === '1' || !apiKey);
  const token =
    options.token ?? process.env.DEMO_TOKEN ?? crypto.randomBytes(18).toString('base64url');
  const ttlMinutes = options.ttlMinutes ?? Number(process.env.DEMO_TTL_MINUTES || 60);

  const shieldCoreSource = fs.readFileSync(path.join(ROOT, 'src', 'shield-core.js'), 'utf8');
  const readinessSource = fs.readFileSync(path.join(ROOT, 'src', 'record-readiness.js'), 'utf8');
  const staticFiles = new Map([
    ['/', ['web/index.html', 'text/html; charset=utf-8']],
    ['/index.html', ['web/index.html', 'text/html; charset=utf-8']],
    ['/app.js', ['web/app.js', 'text/javascript; charset=utf-8']],
    ['/styles.css', ['web/styles.css', 'text/css; charset=utf-8']],
  ]);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/record-readiness.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(
        'var module = { exports: {} };\n' +
          readinessSource +
          '\nwindow.RecordReadiness = module.exports.RecordReadiness;\n',
      );
      return;
    }
    if (url.pathname === '/shield-core.js') {
      // Serve the untouched CommonJS state machine to the browser.
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(
        'var module = { exports: {} };\n' +
          shieldCoreSource +
          '\nwindow.ShieldCore = module.exports.ShieldCore;\n',
      );
      return;
    }
    const entry = staticFiles.get(url.pathname);
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    fs.readFile(path.join(ROOT, entry[0]), (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('server error');
        return;
      }
      res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-store' });
      res.end(data);
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  let activeSession = null;

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    const given = url.searchParams.get('t') || '';
    const ok =
      url.pathname === '/ws' &&
      given.length === token.length &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
    if (!ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (activeSession) {
      socket.write('HTTP/1.1 409 Conflict\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws) => {
    const session = new Session(ws, { apiKey, simulatorMode });
    activeSession = session;
    ws.on('close', () => {
      session.dispose();
      if (activeSession === session) activeSession = null;
    });
    session.hello();
  });

  let ttlTimer = null;
  return {
    server,
    token,
    simulatorMode,
    listen(port = Number(process.env.PORT || 8787), host = '127.0.0.1') {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          if (ttlMinutes > 0) {
            ttlTimer = setTimeout(() => {
              console.log(`[demo-server] TTL ${ttlMinutes} min reached, shutting down.`);
              this.close().then(() => process.exit(0));
            }, ttlMinutes * 60_000);
            ttlTimer.unref();
          }
          resolve(server.address());
        });
      });
    },
    close() {
      if (ttlTimer) clearTimeout(ttlTimer);
      for (const client of wss.clients) client.terminate();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

class Session {
  constructor(ws, { apiKey, simulatorMode }) {
    this.ws = ws;
    this.apiKey = apiKey;
    this.simulatorMode = simulatorMode;
    this.sim = simulatorMode ? new Simulator() : null;
    this.tickTimer = null;
    this.sdk = null;
    this.sdkReady = false;
    this.sdkRunning = false;
    this._lastFrameError = '';
    this._lastFrameErrorAt = 0;
    this.rebaser = new TimestampRebaser();
    this.decodeWorkers = []; // [{ worker, busy }]
    this.recvSeq = 0;
    this.acceptedSeq = -1;
    this.droppedFrames = 0;
    // Frame pacer state (see startPacer): latest decoded frame is
    // pushed into the SDK at a steady 30 fps on a real-time timeline.
    this.latestFrame = null;
    this.frameSeq = 0;
    this.lastPushedSeq = -1;
    this.lastNewFrameAt = 0;
    this.timelineStartMs = null;
    this.lastPushedUs = 0;
    this.pacerTimer = null;
    this.statsTimer = null;
    this.lastError14RestartAt = 0;
    this.stats = { recv: 0, decoded: 0, dropped: 0, pushed: 0, repeated: 0, bytes: 0 };
    this.presence = new PresenceTracker();
    this.live = {
      present: false,
      multipleFaces: false,
      valid: false,
      code: null,
      zone: 'absent',
      blinking: false,
      blinkAt: 0,
      pulseRate: null,
      pulseAt: 0,
      breathingRate: null,
      breathingAt: 0,
      hint: '',
      lastPacketAt: 0,
    };

    ws.on('message', (data, isBinary) => {
      if (isBinary) this.onFrame(data);
      else this.onControl(data.toString());
    });
  }

  send(obj) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(obj));
  }

  hello() {
    this.send({ type: 'hello', mode: this.simulatorMode ? 'simulator' : 'live' });
    if (this.simulatorMode) this.startTicking();
  }

  startTicking() {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      const now = Date.now();
      const signal = this.simulatorMode ? this.sim.sample(now) : this.liveSignal(now);
      this.send({ type: 'signal', signal });
    }, 100);
  }

  liveSignal(now) {
    const stale = now - this.live.lastPacketAt > 2500;
    // Vitals must be fresh to count: a pulse value from a minute ago
    // is not a live signal. 15 s tolerates sparse metric updates.
    const fresh = (at) => !stale && now - at < 15_000;
    const snap = this.presence.snapshot(now);
    return {
      present: snap.present && !stale,
      multipleFaces: snap.multipleFaces && !stale,
      valid: snap.valid && !stale,
      code: snap.code,
      zone: stale ? 'absent' : snap.zone,
      blinking: this.live.blinking && now - this.live.blinkAt < 400,
      pulseRate: fresh(this.live.pulseAt) ? this.live.pulseRate : null,
      breathingRate: fresh(this.live.breathingAt) ? this.live.breathingRate : null,
      hint: snap.hint,
      source: 'live',
    };
  }

  onControl(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.type === 'sim' && this.simulatorMode) {
      const action = msg.action;
      if (action === 'blink') this.sim.blink(Date.now());
      else if (typeof this.sim[action] === 'function') this.sim[action]();
      return;
    }
    if (msg.type === 'start' && !this.simulatorMode) {
      this.startSdk().catch((err) =>
        this.send({ type: 'error', message: `SDK start failed: ${err.message || err}` }),
      );
    }
    if (msg.type === 'stop' && !this.simulatorMode) this.stopSdk();
  }

  async startSdk(withPulse = true) {
    if (this.sdk) return;
    // Required lazily so simulator mode and tests never load the
    // native runtime.
    const { SmartSpectraSDK, MetricType, PixelFormat } =
      require('@smartspectra/node-sdk');
    const { decodeMetrics } = require('@smartspectra/node-sdk/messages');
    this._PixelFormat = PixelFormat;

    const metrics = [MetricType.CHEST_BREATHING, MetricType.BREATHING_RATE, MetricType.BLINKING];
    if (withPulse) metrics.push(MetricType.PULSE_RATE);

    const sdk = new SmartSpectraSDK({
      apiKey: this.apiKey,
      requestedMetrics: metrics,
      enableTelemetry: false,
    });
    this.sdk = sdk;
    this.rebaser.reset();
    this.presence.reset();
    this.live.lastPacketAt = Date.now();
    this.live.hint = 'Starting SmartSpectra…';

    sdk.on('processingStatus', (status) => {
      // 3 = kRunning. Frames sent before this throw kInvalidState
      // ("not in a valid state") and flood the phone UI, so gate
      // sendFrame on the running state instead of start() returning.
      this.sdkRunning = status === 3;
      if (this.sdkRunning) this.live.hint = '';
      this.send({ type: 'sdkStatus', status });
    });

    sdk.on('validationStatus', (code, _ts, hint) => {
      this.live.lastPacketAt = Date.now();
      // Out-of-zone codes (face too low/high/not centered/turned away)
      // count as absent after a short hysteresis, so stepping out of
      // the valid zone locks the shield. See src/validation.js.
      const snap = this.presence.update(code, Date.now(), hint);
      this.live.present = snap.present;
      this.live.multipleFaces = snap.multipleFaces;
      this.live.valid = snap.valid;
      this.live.code = snap.code;
      this.live.zone = snap.zone;
      this.live.hint = snap.hint;
    });

    sdk.on('metrics', (buf) => {
      this.live.lastPacketAt = Date.now();
      let m;
      try {
        m = decodeMetrics(buf);
      } catch {
        return;
      }
      const breathing = m?.breathing?.rate?.at(-1)?.value;
      const pulse = m?.cardio?.pulseRate?.at(-1)?.value;
      const blinking = m?.face?.blinking?.at(-1)?.detected;
      if (m?.face?.blinking?.length || m?.face?.landmarks?.length) {
        this.presence.faceSeen(Date.now());
      }
      if (typeof breathing === 'number' && breathing > 0) {
        this.live.breathingRate = breathing;
        this.live.breathingAt = Date.now();
      }
      if (typeof pulse === 'number' && pulse > 0) {
        this.live.pulseRate = pulse;
        this.live.pulseAt = Date.now();
      }
      if (typeof blinking === 'boolean') {
        this.live.blinking = blinking;
        if (blinking) this.live.blinkAt = Date.now();
      }
      // NOTE: metrics packets must not force present=true. They keep
      // flowing after the person leaves (blink trace, stale vitals),
      // which previously overrode validation absence and the shield
      // never locked (2026-12-22). Presence comes from
      // validationStatus only.
    });

    sdk.on('error', (code, message, retryable) => {
      this.send({
        type: 'error',
        message: `SmartSpectra error ${code}: ${message}${retryable ? ' (retryable)' : ''}`,
      });
      // Key may not be provisioned for cardio; pulse is display-only.
      if (withPulse && (code === 13 || /cardio|device keys/i.test(message))) {
        this.stopSdk()
          .then(() => this.startSdk(false))
          .catch(() => {});
      }
      // Sustained low frame rate ends the session (kError). The frame
      // pacer should prevent this; if it still fires, restart at most
      // once per 20 s — restarting every ~10 s (2026-12-22) meant the
      // session died before pulse/breathing could ever settle, and
      // each restart re-fetched model artifacts.
      if (code === 14) {
        const now = Date.now();
        if (now - this.lastError14RestartAt < 20_000) {
          console.log('[demo-server] error 14 again within 20s; not restarting yet.');
          return;
        }
        this.lastError14RestartAt = now;
        this.stopSdk()
          .then(() => this.startSdk(withPulse))
          .catch(() => {});
      }
    });

    sdk.useCustomInput();
    sdk.start();
    this.sdkReady = true;
    this.timelineStartMs = null;
    this.lastPushedUs = 0;
    this.lastPushedSeq = -1;
    this.startPacer();
    this.startStats();
    this.startTicking();
    this.send({ type: 'started', withPulse });
  }

  async stopSdk() {
    const sdk = this.sdk;
    this.sdk = null;
    this.sdkReady = false;
    this.sdkRunning = false;
    if (this.pacerTimer) { clearInterval(this.pacerTimer); this.pacerTimer = null; }
    if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = null; }
    if (!sdk) return;
    try {
      await sdk.stopAsync();
    } catch {
      /* already stopped */
    }
    try {
      await sdk.destroy();
    } catch {
      /* already destroyed */
    }
  }

  startStats() {
    if (this.statsTimer) return;
    this.statsTimer = setInterval(() => {
      const st = this.stats;
      console.log(
        `[demo-server] frames/5s recv=${st.recv} decoded=${st.decoded} ` +
          `dropped=${st.dropped} pushed=${st.pushed} repeated=${st.repeated} ` +
          `avgJpegKB=${st.recv ? Math.round(st.bytes / st.recv / 1024) : 0} ` +
          `present=${this.live.present} code=${this.live.code} zone=${this.live.zone} pulse=${this.live.pulseRate} breathing=${this.live.breathingRate}`,
      );
      this.stats = { recv: 0, decoded: 0, dropped: 0, pushed: 0, repeated: 0, bytes: 0 };
    }, 5000);
    this.statsTimer.unref();
  }

  /**
   * Pace frames into the SDK at a steady 30 fps on a real-time
   * timeline, repeating the latest decoded frame when the phone /
   * tunnel delivers fewer. Why: the SDK kills the session with
   * error 14 when the frame rate (by capture timestamps) stays low,
   * and over the phone tunnel effective fps collapsed, restarting
   * the session every ~10 s before vitals could settle (2026-12-22).
   * Timestamps stay honest real time; only the latest frame repeats,
   * so pulse/breathing time bases are not distorted. If no new frame
   * arrives for >1.5 s (tab hidden / stream paused) pacing stops
   * instead of freezing a face in frame, and the next frame restarts
   * the SDK timeline.
   */
  startPacer() {
    if (this.pacerTimer) return;
    this.pacerTimer = setInterval(() => {
      if (!this.sdk || !this.sdkReady || !this.latestFrame) return;
      const now = Date.now();
      if (now - this.lastNewFrameAt > 1500) return;
      if (this.timelineStartMs === null) this.timelineStartMs = now;
      let timestampUs = 1_000_000 + (now - this.timelineStartMs) * 1000;
      if (timestampUs <= this.lastPushedUs) timestampUs = this.lastPushedUs + 1;
      this.lastPushedUs = timestampUs;
      const frame = this.latestFrame;
      try {
        this.sdk.sendFrame(
          frame.data,
          frame.width,
          frame.height,
          frame.width * 4,
          this._PixelFormat.kRGBA,
          timestampUs,
        );
        this.stats.pushed += 1;
        if (this.frameSeq === this.lastPushedSeq) this.stats.repeated += 1;
        this.lastPushedSeq = this.frameSeq;
      } catch (err) {
        if (!this.sdkRunning && /valid state/i.test(String(err.message || err))) return;
        const message = `Frame rejected: ${err.message || err}`;
        if (message !== this._lastFrameError || now - this._lastFrameErrorAt > 5000) {
          this._lastFrameError = message;
          this._lastFrameErrorAt = now;
          this.send({ type: 'error', message });
        }
      }
    }, 33);
    this.pacerTimer.unref();
  }

  onFrame(buf) {
    // NOTE: do not gate on sdkRunning. The SDK only transitions
    // kStarting -> kRunning once frames flow; gating frames on
    // kRunning deadlocks the session in "Starting SmartSpectra…"
    // forever (verified 2026-12-20). Early frames may throw
    // kInvalidState; those are swallowed below until running.
    if (this.simulatorMode || !this.sdkReady || !this.sdk) return;
    const frame = parseFrameHeader(buf);
    if (!frame) return;
    this.stats.recv += 1;
    this.stats.bytes += buf.length;
    // Drop rather than queue: a stale frame hurts more than a missing
    // one. Decoding runs in two worker threads (jpeg-js is ~15-25 ms
    // of pure JS per frame; one worker dropped ~25% of frames at
    // 25 fps on this VM, 2026-12-22). Workers may finish out of
    // order, so a decoded frame is accepted only if newer than the
    // last accepted one.
    if (this.decodeWorkers.length === 0) {
      const { Worker } = require('node:worker_threads');
      for (let i = 0; i < 2; i += 1) {
        const entry = { worker: new Worker(path.join(__dirname, 'decode-worker.js')), busy: false };
        entry.worker.on('message', (msg) => {
          entry.busy = false;
          if (!msg.ok || !this.sdk || !this.sdkReady) return;
          if (msg.seq <= this.acceptedSeq) return;
          this.acceptedSeq = msg.seq;
          this.stats.decoded += 1;
          const now = Date.now();
          const paused = this.timelineStartMs !== null && now - this.lastNewFrameAt > 2000;
          this.latestFrame = {
            data: Buffer.from(msg.rgba),
            width: msg.width,
            height: msg.height,
          };
          this.frameSeq += 1;
          this.lastNewFrameAt = now;
          if (paused) {
            // Stream paused > 2 s: docs say stop/start for a fresh
            // timeline. Reset pacing; the pacer resumes on its own.
            const sdk = this.sdk;
            this.timelineStartMs = null;
            this.lastPushedUs = 0;
            this.lastPushedSeq = -1;
            Promise.resolve()
              .then(() => sdk.stopAsync())
              .then(() => {
                if (this.sdk !== sdk) return;
                sdk.useCustomInput();
                sdk.start();
              })
              .catch((err) =>
                this.send({ type: 'error', message: `SDK restart failed: ${err.message || err}` }),
              );
          }
        });
        entry.worker.on('error', () => {
          entry.busy = false;
          this.decodeWorkers = this.decodeWorkers.filter((e) => e !== entry);
        });
        this.decodeWorkers.push(entry);
      }
    }
    const free = this.decodeWorkers.find((e) => !e.busy);
    if (!free) {
      this.droppedFrames += 1;
      this.stats.dropped += 1;
      return;
    }
    free.busy = true;
    this.recvSeq += 1;
    free.worker.postMessage({
      seq: this.recvSeq,
      jpeg: frame.jpeg,
      width: frame.width,
      height: frame.height,
      captureTimestampUs: frame.timestampUs,
    });
  }

  dispose() {
    if (this.tickTimer) clearInterval(this.tickTimer);
    for (const e of this.decodeWorkers) e.worker.terminate().catch(() => {});
    this.decodeWorkers = [];
    this.stopSdk().catch(() => {});
  }
}

if (require.main === module) {
  const demo = createDemoServer();
  demo.listen().then((addr) => {
    const base = `http://127.0.0.1:${addr.port}`;
    console.log(`[demo-server] mode=${demo.simulatorMode ? 'SIMULATOR' : 'LIVE'}`);
    console.log(`[demo-server] local URL: ${base}/?t=${demo.token}`);
    console.log('[demo-server] expose via tunnel for the phone, e.g.:');
    console.log(`[demo-server]   cloudflared tunnel --url ${base}`);
    console.log('[demo-server] then open <tunnel-url>/?t=<token> on the phone.');
    if (demo.simulatorMode && !process.env.SMARTSPECTRA_API_KEY) {
      console.log('[demo-server] no SMARTSPECTRA_API_KEY set: simulator mode.');
    }
  });
}

module.exports = { createDemoServer, parseFrameHeader, TimestampRebaser, FRAME_MAGIC };
