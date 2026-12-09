// lib/inprocess.js — the bubble window lives INSIDE the host Electron process.
//
// Hard rules kept from the standalone runtime:
//   · never call app.quit() — this process hosts the whole IDE
//   · never take the single-instance lock — the host already holds it
//   · every IPC channel is namespaced `dsh-hud:` so other plugins cannot collide

import path from 'path';
import fs from 'fs';
import http from 'http';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import hudCore from './hud-core.cjs';

const {
  WIN_WIDTH,
  WIN_HEIGHT,
  CHANNELS,
  DEFAULT_CONFIG,
  getControlPort,
  loadConfig,
  writeConfigFile,
  clampToDisplays,
  computeWindowBounds,
  getSystemFonts,
  createControlServer,
  createWindowSurfaceGuard
} = hudCore;

export { DEFAULT_CONFIG };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = path.resolve(__dirname, '../runtime');
const INDEX_HTML = path.join(RUNTIME_DIR, 'index.html');
const PRELOAD_JS = path.join(RUNTIME_DIR, 'preload.js');

let cachedElectron;
let cachedElectronChecked = false;

/**
 * Electron main-process API when this plugin runs inside the desktop host, else null.
 * Deliberately does not throw: a plain-Node host simply takes the spawn fallback.
 */
export function loadElectron() {
  if (cachedElectronChecked) return cachedElectron;
  cachedElectronChecked = true;
  try {
    if (!process.versions?.electron) return (cachedElectron = null);
    const require_ = createRequire(import.meta.url);
    const mod = require_('electron');
    cachedElectron = mod?.BrowserWindow && mod?.app && mod?.ipcMain ? mod : null;
  } catch (e) {
    cachedElectron = null;
  }
  return cachedElectron;
}

/**
 * Create the in-process HUD. Returns null when this host is not Electron, so the caller can
 * fall back to spawning `runtime/main.js`.
 */
export function createInProcessHud({ logger, controlPort = getControlPort(), controlToken = '', oldToken = '' } = {}) {
  const el = loadElectron();
  if (!el) return null;
  if (!fs.existsSync(INDEX_HTML)) {
    logger?.warn?.('[dsh-hud] runtime/index.html missing — in-process HUD skipped');
    return null;
  }

  const { app, BrowserWindow, ipcMain, screen, powerMonitor } = el;
  let win = null;
  let server = null;
  let disposed = false;
  let rendererReady = false;
  let lastEventDeliveredAt = 0;
  let dragSaveTimer = null;
  let displayDebounceTimer = null;
  let powerResumeTimer = null;
  let recreateTimer = null;
  let unresponsiveTimer = null;
  let displayListenersBound = false;
  let powerListenersBound = false;
  const pendingEvents = [];

  const loaded = loadConfig({ app, runtimeDir: RUNTIME_DIR });
  let config = loaded.config;
  const configFilePath = loaded.configPath;

  const persistConfig = () => {
    writeConfigFile(configFilePath, config);
  };

  const scheduleDragSave = () => {
    if (dragSaveTimer) clearTimeout(dragSaveTimer);
    dragSaveTimer = setTimeout(() => {
      dragSaveTimer = null;
      persistConfig();
    }, 300);
  };

  const applyIgnoreMouse = () => {
    if (!win || win.isDestroyed()) return;
    try {
      if (config.isMovable) win.setIgnoreMouseEvents(false);
      else win.setIgnoreMouseEvents(true, { forward: true });
    } catch (e) {}
  };

  const place = () => {
    if (!win || win.isDestroyed()) return;
    try {
      const bounds = computeWindowBounds(config, screen, { width: WIN_WIDTH, height: WIN_HEIGHT });
      win.setBounds(bounds);
    } catch (e) {}
  };

  const scheduleRecreate = (reason, delayMs = 350) => {
    if (disposed || recreateTimer) return;
    logger?.warn?.(`[dsh-hud] recreating in-process HUD window (${reason})`);
    rendererReady = false;
    if (unresponsiveTimer) {
      clearTimeout(unresponsiveTimer);
      unresponsiveTimer = null;
    }
    const oldWin = win;
    win = null;
    if (oldWin && !oldWin.isDestroyed()) {
      try { oldWin.destroy(); } catch (e) {}
    }
    recreateTimer = setTimeout(() => {
      recreateTimer = null;
      if (!disposed) ensureWindow();
    }, delayMs);
  };

  const surfaceGuard = createWindowSurfaceGuard({
    getWindow: () => win,
    applyIgnoreMouseEvents: applyIgnoreMouse,
    updateWindowPosition: place,
    onNeedsRecreate: (reason) => scheduleRecreate(reason)
  });

  const onDisplayChanged = () => {
    if (disposed) return;
    if (displayDebounceTimer) clearTimeout(displayDebounceTimer);
    displayDebounceTimer = setTimeout(() => {
      displayDebounceTimer = null;
      if (!disposed) {
        surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true, reposition: true });
      }
    }, 400);
  };

  const onPowerRecovery = () => {
    if (disposed) return;
    if (powerResumeTimer) clearTimeout(powerResumeTimer);
    powerResumeTimer = setTimeout(() => {
      powerResumeTimer = null;
      if (!disposed) {
        surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true, reposition: true });
      }
    }, 1200);
  };

  const bindDisplayListeners = () => {
    if (!displayListenersBound && screen && typeof screen.on === 'function') {
      displayListenersBound = true;
      screen.on('display-removed', onDisplayChanged);
      screen.on('display-metrics-changed', onDisplayChanged);
      screen.on('display-added', onDisplayChanged);
    }
    if (!powerListenersBound && powerMonitor && typeof powerMonitor.on === 'function') {
      powerListenersBound = true;
      try {
        powerMonitor.on('resume', onPowerRecovery);
        powerMonitor.on('unlock-screen', onPowerRecovery);
      } catch (e) {}
    }
  };

  const unbindDisplayListeners = () => {
    if (displayListenersBound && screen && typeof screen.removeListener === 'function') {
      displayListenersBound = false;
      try {
        screen.removeListener('display-removed', onDisplayChanged);
        screen.removeListener('display-metrics-changed', onDisplayChanged);
        screen.removeListener('display-added', onDisplayChanged);
      } catch (e) {}
    }
    if (powerListenersBound && powerMonitor && typeof powerMonitor.removeListener === 'function') {
      powerListenersBound = false;
      try {
        powerMonitor.removeListener('resume', onPowerRecovery);
        powerMonitor.removeListener('unlock-screen', onPowerRecovery);
      } catch (e) {}
    }
  };

  const saveConfigPatch = (patch) => {
    const previous = { ...config };
    config = { ...config, ...patch };
    persistConfig();

    const posChanged =
      (patch.screenPosition !== undefined && patch.screenPosition !== previous.screenPosition) ||
      patch.customX !== undefined ||
      patch.customY !== undefined;
    if (posChanged) place();
    if (config.isMovable !== previous.isMovable) applyIgnoreMouse();
    if (win && !win.isDestroyed()) win.webContents.send(CHANNELS.CONFIG_UPDATED, config);
    return config;
  };

  const ensureWindow = () => {
    if (disposed) return null;
    if (surfaceGuard.isWindowHealthy()) return win;
    if (!app.isReady()) return null;

    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch (e) {}
    }
    rendererReady = false;
    const bounds = computeWindowBounds(config, screen, { width: WIN_WIDTH, height: WIN_HEIGHT });

    const created = new BrowserWindow({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      show: false,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      resizable: false,
      focusable: true,
      webPreferences: {
        preload: PRELOAD_JS,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
        paintWhenInitiallyHidden: true
      }
    });
    win = created;

    bindDisplayListeners();
    created.setAlwaysOnTop(true, 'screen-saver');
    try { created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) {}
    created.webContents.setBackgroundThrottling(false);

    created.once('ready-to-show', () => {
      if (win === created && !created.isDestroyed()) {
        created.showInactive();
        surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true });
      }
    });
    created.webContents.on('did-finish-load', () => {
      if (win !== created || created.isDestroyed()) return;
      rendererReady = true;
      applyIgnoreMouse();
      surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true });
      try {
        created.webContents.send(CHANNELS.CONFIG_UPDATED, config);
      } catch (e) {}
      while (pendingEvents.length > 0 && win === created && !created.isDestroyed()) {
        const queued = pendingEvents.shift();
        try {
          created.webContents.send(queued.channel, queued.payload);
          lastEventDeliveredAt = Date.now();
        } catch (e) {
          break;
        }
      }
    });
    created.webContents.on('render-process-gone', (_event, details) => {
      if (disposed || win !== created) return;
      rendererReady = false;
      surfaceGuard.requestRecreate(`render-process-gone:${details?.reason || 'unknown'}`);
    });
    created.on('unresponsive', () => {
      if (disposed || win !== created) return;
      if (unresponsiveTimer) clearTimeout(unresponsiveTimer);
      unresponsiveTimer = setTimeout(() => {
        unresponsiveTimer = null;
        if (!disposed && win === created) {
          surfaceGuard.requestRecreate('window-unresponsive');
        }
      }, 4000);
    });
    created.on('responsive', () => {
      if (unresponsiveTimer) {
        clearTimeout(unresponsiveTimer);
        unresponsiveTimer = null;
      }
    });
    created.on('closed', () => {
      if (win === created) {
        win = null;
        rendererReady = false;
      }
      if (unresponsiveTimer) {
        clearTimeout(unresponsiveTimer);
        unresponsiveTimer = null;
      }
    });
    created.loadFile(INDEX_HTML).catch((err) => logger?.warn?.(`[dsh-hud] load failed: ${err?.message ?? err}`));

    // 兜底：个别环境 ready-to-show 不触发
    setTimeout(() => {
      if (win === created && !created.isDestroyed() && !created.isVisible()) {
        created.showInactive();
        surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true });
      }
    }, 600);

    return created;
  };

  const send = (channel, payload, { forceReassert = false } = {}) => {
    const w = ensureWindow();
    if (!w) return false;
    if (!rendererReady || w.webContents.isLoadingMainFrame()) {
      pendingEvents.push({ channel, payload });
      if (pendingEvents.length > 50) pendingEvents.shift();
      return true;
    }
    const nowTs = Date.now();
    const wasLongIdle = lastEventDeliveredAt > 0 && nowTs - lastEventDeliveredAt >= 5 * 60 * 1000;
    if (!surfaceGuard.ensureVisibleAndOnTop({ forceReassert: forceReassert || wasLongIdle })) {
      pendingEvents.push({ channel, payload });
      if (pendingEvents.length > 50) pendingEvents.shift();
      return false;
    }
    try {
      w.webContents.send(channel, payload);
      lastEventDeliveredAt = nowTs;
      return true;
    } catch (e) {
      pendingEvents.push({ channel, payload });
      if (pendingEvents.length > 50) pendingEvents.shift();
      surfaceGuard.requestRecreate('inprocess-send-failed');
      return false;
    }
  };

  // Drag IPC: move uses setBounds (prevents Windows DPI size drift, no disk IO); end clamps & persists once
  const onDragMove = (_event, pos) => {
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return;
    if (!win || win.isDestroyed()) return;
    const x = Math.round(pos.x);
    const y = Math.round(pos.y);
    win.setBounds({ x, y, width: WIN_WIDTH, height: WIN_HEIGHT });
    config = { ...config, screenPosition: 'custom', customX: x, customY: y };
  };

  const onDragEnd = (_event, pos) => {
    const rawX = pos && typeof pos.x === 'number' ? pos.x : config.customX;
    const rawY = pos && typeof pos.y === 'number' ? pos.y : config.customY;
    if (typeof rawX === 'number' && Number.isFinite(rawX) && typeof rawY === 'number' && Number.isFinite(rawY)) {
      const clamped = clampToDisplays(rawX, rawY, WIN_WIDTH, WIN_HEIGHT, screen);
      if (win && !win.isDestroyed()) win.setBounds(clamped);
      config = { ...config, screenPosition: 'custom', customX: clamped.x, customY: clamped.y };
    }
    if (dragSaveTimer) { clearTimeout(dragSaveTimer); dragSaveTimer = null; }
    persistConfig();
  };

  const onDraggedLegacy = (_event, pos) => {
    onDragMove(_event, pos);
    scheduleDragSave();
  };

  try {
    ipcMain.on(CHANNELS.DRAG_MOVE, onDragMove);
    ipcMain.on(CHANNELS.DRAG_END, onDragEnd);
    ipcMain.on(CHANNELS.DRAGGED_LEGACY, onDraggedLegacy);
  } catch (e) {
    logger?.warn?.(`[dsh-hud] ipc bind failed: ${e?.message ?? e}`);
  }

  const askOldInstanceToQuit = (done) => {
    try {
      const headers = oldToken ? { 'X-DSH-HUD-Token': oldToken } : {};
      const req = http.request(
        { host: '127.0.0.1', port: controlPort, path: '/api/quit', method: 'POST', headers, timeout: 800 },
        (res) => { res.resume(); done(); }
      );
      req.on('error', () => done());
      req.on('timeout', () => { req.destroy(); done(); });
      req.end();
    } catch (e) {
      done();
    }
  };

  const startControlServer = (attempt = 0) => {
    try {
      server = createControlServer({
        token: controlToken,
        getConfig: () => config,
        onConfigPatch: (patch) => saveConfigPatch(patch),
        onTestBubble: ({ text, mode }) => {
          send(
            CHANNELS.EVENT,
            { type: 'testBubble', text, mode: mode || 'preview', timestamp: Date.now() },
            { forceReassert: true }
          );
        },
        onQuit: () => {
          // in-process HUD quits by unloading the plugin
        },
        getHealth: () => ({
          ok: true,
          mode: 'in-process',
          windowAlive: surfaceGuard.isWindowHealthy(),
          rendererReady,
          visible: Boolean(win && !win.isDestroyed() && win.isVisible()),
          alwaysOnTop: Boolean(win && !win.isDestroyed() && win.isAlwaysOnTop()),
          uptimeSec: Math.round(process.uptime())
        }),
        getFonts: getSystemFonts
      });

      server.on('error', (err) => {
        if (err?.code !== 'EADDRINUSE') {
          logger?.warn?.(`[dsh-hud] control server error: ${err?.message ?? err}`);
          return;
        }
        if (attempt === 0) {
          logger?.info?.(`[dsh-hud] port ${controlPort} busy — asking the old standalone HUD to quit`);
          askOldInstanceToQuit(() => {
            try { server?.close(); } catch (e) {}
            setTimeout(() => startControlServer(1), 400);
          });
          return;
        }
        logger?.warn?.(`[dsh-hud] control port ${controlPort} still busy; settings page may talk to the old window`);
      });

      server.listen(controlPort, '127.0.0.1');
    } catch (e) {
      logger?.warn?.(`[dsh-hud] control server start failed: ${e?.message ?? e}`);
    }
  };

  if (app.isReady()) {
    ensureWindow();
    startControlServer();
  } else {
    app.whenReady().then(() => { ensureWindow(); startControlServer(); }).catch(() => {});
  }

  return {
    get mode() { return 'in-process'; },
    get config() { return config; },
    isAlive() { return Boolean(win && !win.isDestroyed()); },
    pushWorkStatus(state, task) {
      return send(CHANNELS.EVENT, { type: 'workStatus', state, task: task ?? null, timestamp: Date.now() });
    },
    pushNotify(event) {
      return send(CHANNELS.EVENT, { type: 'notify', event, timestamp: Date.now() });
    },
    pushWaitingStatus(waiting) {
      return send(CHANNELS.EVENT, {
        type: 'waitingStatus',
        count: waiting?.count ?? 0,
        items: Array.isArray(waiting?.items) ? waiting.items : [],
        timestamp: Date.now()
      });
    },
    pushTestBubble(text, mode = 'preview') {
      return send(CHANNELS.EVENT, { type: 'testBubble', text, mode, timestamp: Date.now() });
    },
    focusWindow() {
      if (win && !win.isDestroyed()) win.showInactive();
    },
    dispose() {
      disposed = true;
      if (dragSaveTimer) {
        clearTimeout(dragSaveTimer);
        dragSaveTimer = null;
        persistConfig();
      }
      if (displayDebounceTimer) { clearTimeout(displayDebounceTimer); displayDebounceTimer = null; }
      if (powerResumeTimer) { clearTimeout(powerResumeTimer); powerResumeTimer = null; }
      if (recreateTimer) { clearTimeout(recreateTimer); recreateTimer = null; }
      if (unresponsiveTimer) { clearTimeout(unresponsiveTimer); unresponsiveTimer = null; }
      pendingEvents.length = 0;
      unbindDisplayListeners();
      try {
        ipcMain.removeListener(CHANNELS.DRAG_MOVE, onDragMove);
        ipcMain.removeListener(CHANNELS.DRAG_END, onDragEnd);
        ipcMain.removeListener(CHANNELS.DRAGGED_LEGACY, onDraggedLegacy);
      } catch (e) {}
      try { server?.close(); } catch (e) {}
      server = null;
      try { if (win && !win.isDestroyed()) win.destroy(); } catch (e) {}
      win = null;
    }
  };
}
