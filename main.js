'use strict';

// Shoulder-Surf Shield — Electron main process.
// Wiring follows the official SmartSpectra electron-quickstart:
// bindSmartSpectraIpc(window) in main, SDK preload bridge in renderer,
// camera permission granted only to the bundled file:// page.

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, session } = require('electron');

// Minimal .env loader (KEY=value lines) so users can keep the key out of
// shell history. Existing environment variables win. .env is gitignored.
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch {
  /* .env is optional */
}

// In a packaged build the native SmartSpectra runtime ships as an extra
// resource at resources/smartspectra/ (see package.json build config),
// because a .dylib/.dll/.so cannot be loaded from inside app.asar.
// During `npm start` this is skipped and the resolver uses the
// per-platform package in node_modules.
if (app.isPackaged && !process.env.SMARTSPECTRA_CAPI_PATH) {
  const LIB = {
    darwin: 'libsmartspectra_capi.dylib',
    win32: 'smartspectra_capi.dll',
    linux: 'libsmartspectra_capi.so',
  }[process.platform];
  if (LIB) {
    process.env.SMARTSPECTRA_CAPI_PATH = path.join(
      process.resourcesPath,
      'smartspectra',
      LIB,
    );
  }
}

const { bindSmartSpectraIpc } = require('@smartspectra/node-sdk/main');

function createWindow() {
  const win = new BrowserWindow({
    width: 1120,
    height: 780,
    backgroundColor: '#0e1116',
    title: 'Shoulder-Surf Shield',
    webPreferences: {
      // Our preload requires the SDK preload bridge and exposes only
      // two values (env API key presence + simulator flag) to the page.
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
    },
  });

  bindSmartSpectraIpc(win);

  // Only ever render our own bundled page; block popups/remote content
  // that could inherit the camera grant.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });

  win.loadFile(path.join(__dirname, 'index.html'));
  return win;
}

app.whenReady().then(() => {
  // Grant camera only, video-only, and only to the bundled local page.
  // The OS prompt/indicator still fires normally (macOS).
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const url = (details && details.requestingUrl) || (wc && wc.getURL()) || '';
    const mediaTypes = (details && details.mediaTypes) || [];
    const cameraOnly = mediaTypes.length === 1 && mediaTypes[0] === 'video';
    callback(permission === 'media' && cameraOnly && url.startsWith('file://'));
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
