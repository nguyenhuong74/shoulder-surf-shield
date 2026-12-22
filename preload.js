'use strict';

// Preload: install the SmartSpectra bridge (per official docs, an app
// with its own preload requires the SDK preload from it), then expose a
// minimal, read-only env handoff. The API key value itself is passed
// only so the renderer can prefill the masked key field when the user
// launched with SMARTSPECTRA_API_KEY set; it is never stored by the app.

require('@smartspectra/node-sdk/preload');

const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('shieldEnv', {
  apiKeyFromEnv: process.env.SMARTSPECTRA_API_KEY || '',
  simulatorByDefault: process.env.SHIELD_SIMULATOR === '1',
  platform: process.platform,
});
