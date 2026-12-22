'use strict';
/**
 * JPEG decode worker for the phone demo server.
 *
 * jpeg-js decoding a 640x480 frame takes ~20 ms of pure JS; doing it
 * on the main thread at 30 fps starves the WebSocket signal tick and
 * the HTTP server (verified 2026-12-20: only a handful of signal
 * messages in 45 s). Decoding here keeps the main loop responsive;
 * the session drops frames while this worker is busy instead of
 * queueing stale ones.
 */
const { parentPort } = require('node:worker_threads');
const jpeg = require('jpeg-js');

parentPort.on('message', (msg) => {
  try {
    const decoded = jpeg.decode(Buffer.from(msg.jpeg), {
      useTArray: true,
      formatAsRGBA: true,
    });
    if (!decoded || decoded.width !== msg.width || decoded.height !== msg.height) {
      parentPort.postMessage({ ok: false, seq: msg.seq, captureTimestampUs: msg.captureTimestampUs });
      return;
    }
    const rgba = Buffer.from(decoded.data);
    parentPort.postMessage(
      { ok: true, seq: msg.seq, rgba, width: decoded.width, height: decoded.height, captureTimestampUs: msg.captureTimestampUs },
      [rgba.buffer],
    );
  } catch {
    parentPort.postMessage({ ok: false, seq: msg.seq, captureTimestampUs: msg.captureTimestampUs });
  }
});
