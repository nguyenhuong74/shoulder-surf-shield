# 🛡 Shoulder-Surf Shield

**Your laptop notes lock themselves when you walk away — and blur the moment
someone leans in behind you. Come back, blink twice, keep working.**

Built for the [Presage SmartSpectra SDK Challenge: Round Two](https://dev.to/challenges/presage-2026-12-09)
on DEV. Phone privacy screens exist, but laptops — where contracts, launch
codes and personal notes actually sit open in cafés and open-plan offices —
mostly don't have them, and a static filter can't react when you stand up.
Shoulder-Surf Shield uses the webcam you already have as a presence sensor.

## How it responds to live human signals

| SmartSpectra signal | What it does in the app |
| --- | --- |
| `validationStatus` `kNoFaceFound` / out-of-zone codes (face too low/high/not centered/turned away) | You left the valid zone → after a short hysteresis + 1.2 s grace the note blurs and locks |
| `validationStatus` `kMultipleFacesFound` | A second person leans in → locks within 0.6 s, even while you're present |
| `face.blinking` samples stopping | Also treated as absence: once the SDK judges the frame rate too low it sticks on `kFrameRateTooLow` and stops reporting absence, but face metrics stop within a second of leaving — so presence requires fresh face samples (`src/validation.js`) |
| `face.blinking` (`MetricType.BLINKING`) | Two deliberate blinks (rising-edge, 400 ms debounce) within 4 s unlock |
| `breathing.rate` (`MetricType.BREATHING_RATE`) | Shown live as presence proof |
| `cardio.pulseRate` (`MetricType.PULSE_RATE`) | Shown live as presence proof; optional if your key lacks cardio |
| Metrics packets stopping > 2.5 s | Treated as absence (camera covered/unplugged) |

Natural blinks while unlocked are ignored — blinking is only read as an
unlock gesture while the shield is locked. Brief look-aways inside the
grace period don't lock, so glancing at a second monitor is fine.

## Run it

Requirements: Node.js ≥ 20 (24 LTS recommended), a webcam, and a free
SmartSpectra API key from <https://physiology.presagetech.com>.
Supported platforms (per the SDK): macOS Apple Silicon, Windows x64,
Linux x64/ARM64 (glibc ≥ 2.35).

```bash
npm install   # also downloads the SDK's per-platform native runtimes (large, expected)
npm start
```

Then either paste your API key into the app (kept in memory only), or
provide it via the environment:

```bash
# macOS / Linux
SMARTSPECTRA_API_KEY=your_key npm start
# Windows PowerShell
$env:SMARTSPECTRA_API_KEY="your_key"; npm start
```

…or copy `.env.example` to `.env` and put the key there (`.env` is
gitignored; never commit a real key). Tick the consent box, press
**Start camera**, sit in frame, then stand up and watch it lock.
Return and blink twice to unlock.

> VS Code terminal note: if the app exits immediately, `ELECTRON_RUN_AS_NODE=1`
> is set in your environment. Launch with it cleared
> (`env -u ELECTRON_RUN_AS_NODE npm start`) or use a regular terminal.

### No camera / no key? Simulator

```bash
npm run simulator   # Electron UI with synthetic signals, clearly labeled
npm run simulate    # headless scripted replay in the terminal
npm test            # unit tests for the lock state machine + demo server
```

The simulator emits the exact same normalized signal shape as the live
adapter, so the whole lock/unlock flow is testable anywhere. It is never
presented as live measurement.

### Phone-camera demo mode (how the submission video was recorded)

The author has no laptop, so the demo video uses a phone as the camera.
The SmartSpectra Node SDK has no browser build, so a small Node server
runs the SDK server-side and the phone browser streams camera frames to
it — the same architecture several other challenge entries use:

```
phone browser (getUserMedia, 384x512 portrait JPEG @ ~25 fps, framing guides on screen)
  └─ JPEG frames + capture timestamps over WebSocket
       └─ server/demo-server.js (@smartspectra/node-sdk,
          useCustomInput() + sendFrame(rgba, …, PixelFormat.kRGBA, ts))
            └─ normalized signals back over the same WebSocket
                 └─ src/shield-core.js state machine in the phone browser
```

```bash
SMARTSPECTRA_API_KEY=<redacted> npm run demo      # live SDK session
npm run demo:sim                                  # simulator, no key/camera
```

The server prints a local URL with a one-time access token
(`/?t=…`); expose it to the phone through an HTTPS tunnel
(`getUserMedia` requires a secure context), e.g.
`cloudflared tunnel --url http://127.0.0.1:8787` or ngrok, and open
`<tunnel-url>/?t=<token>` on the phone. The API key stays on the
server and is never sent to the browser. One session at a time; the
server exits by itself after `DEMO_TTL_MINUTES` (default 60). Run it
only while recording, then stop it.

Frame timestamps are capture timestamps (µs, strictly increasing);
the server rebases them onto the SDK timeline and restarts the SDK
session after a > 2 s pause, per the SDK docs (`kTimestampGap`).
Frames are dropped under backpressure rather than queued stale.

## Architecture

```
main.js        Electron main: window, camera-permission scoping,
               bindSmartSpectraIpc() from @smartspectra/node-sdk/main
preload.js     SDK preload bridge + minimal env handoff (contextIsolation on)
renderer.js    UI + live adapter (@smartspectra/node-sdk/renderer,
               decodeMetrics from @smartspectra/node-sdk/messages),
               bundled by esbuild into dist/renderer.bundle.js
src/shield-core.js   Pure presence-lock state machine (no DOM, no SDK)
src/record-readiness.js  READY-to-record gate: green only after presence +
                     presence + at least one plausible vital (pulse or breathing) are live together for 3 s, then latches
src/simulator.js     Deterministic synthetic signal source + scripted timeline
server/demo-server.js  Phone-demo server: SDK server-side via
                     useCustomInput()/sendFrame(), WebSocket frame intake,
                     one-time token, simulator mode over the same protocol
web/                 Mobile-first phone UI (consent, secret note, vitals);
                     shield-core.js is served to it unchanged
test/          node:test unit tests for the state machine
scripts/simulate.js  Headless replay of the scripted timeline
```

The lock logic is deliberately SDK-free and unit-tested; the live adapter
and the simulator are interchangeable signal sources feeding it.

## Consent & data handling

**Electron app (the product):**

- The camera starts only after you tick the consent box and press
  **Start camera**. The OS camera indicator behaves normally.
- Frames are processed **on-device** by the SmartSpectra native runtime.
  This app records nothing, stores no video or images, and uploads no
  frames or vitals.
- The only network use is the SDK validating your API key with Presage
  (and checking credits). SDK telemetry is explicitly disabled
  (`enableTelemetry: false`).
- Your API key is held in memory (or read from your environment / local
  `.env`) and is never written to disk by the app or committed to the repo.
- Stop releases the camera immediately.

**Phone-camera demo mode (recording setup only, disclosed honestly):**

- The phone browser asks for camera permission only after the consent
  checkbox, which states that frames go to the demo server.
- During the recording, JPEG camera frames travel from the phone to
  the author's own demo server (through an HTTPS tunnel), where the
  SDK measures presence/blinking/breathing/pulse. Frames are decoded
  and processed **in memory only** — never recorded, stored, logged or
  shared — and are discarded as soon as `sendFrame()` returns.
- The demo server requires a one-time token in the URL, allows a
  single session, keeps the API key server-side, disables SDK
  telemetry, and shuts itself down after an hour. It exists only so a
  phone can stand in for a laptop webcam in the demo video; judges
  running the Electron app get the fully on-device path above.

## Honest limitations

- This is an **anti-shoulder-surfing layer, not identity authentication**.
  Anyone who sits down and blinks twice can unlock it. It stops casual
  reading by passers-by and the "forgot to lock my screen" problem — not
  a determined attacker with physical access. Keep your OS lock screen.
- **Not a medical device.** Pulse and breathing values are wellness /
  informational signals from the SDK, shown as presence proof, not
  diagnosis or monitoring.
- Blink unlock assumes you can blink on cue; a clearly labeled manual
  unlock button is provided as an accessibility fallback.
- Detection depends on lighting, camera angle and the SDK's validation
  hints (shown live in the app). Very dark rooms will degrade it.
- The SDK's valid framing zone is a desk-webcam distance — face centered,
  chest in view. That fits a laptop on a desk; it does not fit a phone
  held close, and the demo video shows that honestly (face high in frame,
  breathing live, pulse not yet showing a number in that take).
- Pulse rate requires an API key provisioned for cardio metrics; if yours
  isn't, the app automatically retries without pulse and still works on
  breathing + blink + presence.

## License

MIT for the app code. The SmartSpectra SDK is © Presage Technologies and
subject to its own terms.
