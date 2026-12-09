'use strict';

const { app, BrowserWindow, screen, ipcMain, powerMonitor } = require('electron');
const path = require('path');
const http = require('http');
const { exec } = require('child_process');
const {
  WIN_WIDTH,
  WIN_HEIGHT,
  CHANNELS,
  getControlPort,
  generateControlToken,
  readStoredControlToken,
  writeStoredControlToken,
  isPidAlive,
  appendDiagnosticLog,
  loadConfig,
  writeConfigFile,
  clampToDisplays,
  computeWindowBounds,
  getSystemFonts,
  createControlServer,
  createSeqDeduper,
  createWindowSurfaceGuard
} = require('../lib/hud-core.cjs');

let mainWindow = null;
let controlServer = null;
let dragSaveTimer = null;
let parentWatchTimer = null;
let displayDebounceTimer = null;
let powerResumeTimer = null;
let recreateTimer = null;
let unresponsiveTimer = null;
let pingTimer = null;
let pingSeq = 0;
let pendingPingId = 0;
let lastEventDeliveredAt = 0;
let rendererReady = false;
let isQuitting = false;
let isRecreatingWindow = false;
let displayListenersBound = false;
let systemListenersBound = false;
const seqDeduper = createSeqDeduper();

function hudLog(message) {
  appendDiagnosticLog(`[runtime] ${message}`);
}

process.on('uncaughtException', (err) => {
  hudLog(`uncaughtException: ${err?.stack || err?.message || err}`);
});

process.on('unhandledRejection', (reason) => {
  hudLog(`unhandledRejection: ${reason?.stack || reason?.message || reason}`);
});

const CONTROL_PORT = getControlPort();
const CONTROL_TOKEN = process.env.DSH_HUD_CONTROL_TOKEN || readStoredControlToken() || (() => {
  const tok = generateControlToken();
  writeStoredControlToken(tok);
  return tok;
})();
const PUSH_MODE = process.env.DSH_HUD_PUSH_MODE === '1';
const PARENT_PID = parseInt(process.env.DSH_HUD_PARENT_PID || '0', 10) || 0;

// 独立的 app 名：让 userData 落到 %APPDATA%/dsh-hud
try { app.setName('dsh-hud'); } catch (e) {}

const loadedConfig = loadConfig({ app, runtimeDir: __dirname });
let hudConfig = loadedConfig.config;
const CONFIG_PATH = loadedConfig.configPath;

function persistConfig() {
  writeConfigFile(CONFIG_PATH, hudConfig);
}

function scheduleDragSave() {
  if (dragSaveTimer) clearTimeout(dragSaveTimer);
  dragSaveTimer = setTimeout(() => {
    dragSaveTimer = null;
    persistConfig();
  }, 300);
}

function updateWindowPosition() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const bounds = computeWindowBounds(hudConfig, screen, { width: WIN_WIDTH, height: WIN_HEIGHT });
    mainWindow.setBounds(bounds);
  } catch (e) {
    hudLog(`updateWindowPosition error: ${e?.message ?? e}`);
  }
}

function applyIgnoreMouseEvents() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    if (hudConfig.isMovable) {
      mainWindow.setIgnoreMouseEvents(false);
    } else {
      mainWindow.setIgnoreMouseEvents(true, { forward: true });
    }
  } catch (e) {}
}

function clearPendingPing() {
  pendingPingId = 0;
  if (pingTimer) {
    clearTimeout(pingTimer);
    pingTimer = null;
  }
}

function scheduleWindowRecreate(reason, delayMs = 350) {
  if (isQuitting || recreateTimer) return;
  hudLog(`scheduling window recreate reason=${reason} delayMs=${delayMs}`);
  clearPendingPing();
  if (unresponsiveTimer) {
    clearTimeout(unresponsiveTimer);
    unresponsiveTimer = null;
  }
  rendererReady = false;
  isRecreatingWindow = true;

  const oldWin = mainWindow;
  mainWindow = null;
  if (oldWin && !oldWin.isDestroyed()) {
    try { oldWin.destroy(); } catch (e) {}
  }

  recreateTimer = setTimeout(() => {
    recreateTimer = null;
    if (isQuitting) {
      isRecreatingWindow = false;
      return;
    }
    try {
      createWindow();
    } catch (err) {
      hudLog(`recreateWindow failed: ${err?.message ?? err}`);
    } finally {
      isRecreatingWindow = false;
    }
  }, delayMs);
}

const surfaceGuard = createWindowSurfaceGuard({
  getWindow: () => mainWindow,
  applyIgnoreMouseEvents,
  updateWindowPosition,
  onNeedsRecreate: (reason) => scheduleWindowRecreate(reason, reason === 'gpu-process-gone' ? 1000 : 350)
});

function probeRendererLiveness(reason) {
  if (isQuitting || !rendererReady || !surfaceGuard.isWindowHealthy()) return;
  if (pendingPingId) return;
  pingSeq += 1;
  const id = pingSeq;
  pendingPingId = id;
  try {
    mainWindow.webContents.send(CHANNELS.PING, id);
  } catch (e) {
    clearPendingPing();
    surfaceGuard.requestRecreate(`ping-send-failed:${reason}`);
    return;
  }
  pingTimer = setTimeout(() => {
    pingTimer = null;
    if (pendingPingId !== id) return;
    pendingPingId = 0;
    hudLog(`renderer ping timeout (${reason})`);
    surfaceGuard.requestRecreate(`renderer-ping-timeout:${reason}`);
  }, 4000);
}

function scheduleDisplayRecovery(source) {
  if (isQuitting) return;
  if (displayDebounceTimer) clearTimeout(displayDebounceTimer);
  displayDebounceTimer = setTimeout(() => {
    displayDebounceTimer = null;
    if (isQuitting) return;
    hudLog(`surface recovery via ${source}`);
    surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true, reposition: true });
  }, 400);
}

function schedulePowerRecovery(source) {
  if (isQuitting) return;
  if (powerResumeTimer) clearTimeout(powerResumeTimer);
  powerResumeTimer = setTimeout(() => {
    powerResumeTimer = null;
    if (isQuitting) return;
    hudLog(`power recovery via ${source}`);
    const ok = surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true, reposition: true });
    if (ok) probeRendererLiveness(source);
  }, 1200);
}

function saveConfigPatch(patch) {
  const oldPos = hudConfig.screenPosition;
  const oldMovable = hudConfig.isMovable;
  hudConfig = { ...hudConfig, ...patch };
  persistConfig();

  const posChanged =
    (patch.screenPosition !== undefined && patch.screenPosition !== oldPos) ||
    patch.customX !== undefined ||
    patch.customY !== undefined;
  if (posChanged) {
    updateWindowPosition();
  }

  if (hudConfig.isMovable !== oldMovable) {
    applyIgnoreMouseEvents();
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(CHANNELS.CONFIG_UPDATED, hudConfig);
  }
  return hudConfig;
}

function startLocalControlServer() {
  controlServer = createControlServer({
    token: CONTROL_TOKEN,
    getConfig: () => hudConfig,
    onConfigPatch: (patch) => saveConfigPatch(patch),
    onTestBubble: ({ text, mode }) => {
      const payload = {
        type: 'testBubble',
        text,
        mode: mode || 'preview',
        timestamp: Date.now()
      };
      if (rendererReady && surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true })) {
        try {
          mainWindow.webContents.send(CHANNELS.EVENT, payload);
          return;
        } catch (e) {
          surfaceGuard.requestRecreate('test-bubble-send-failed');
        }
      }
      pendingPushedEvents.push({ kind: 'testBubble', payload });
      if (pendingPushedEvents.length > 50) pendingPushedEvents.shift();
    },
    onEvent: (item) => handlePushedEvent(item),
    onQuit: () => {
      isQuitting = true;
      setTimeout(() => {
        try { app.quit(); } catch (e) {}
      }, 50);
    },
    getHealth: () => ({
      ok: true,
      windowAlive: surfaceGuard.isWindowHealthy(),
      rendererReady,
      visible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
      alwaysOnTop: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop()),
      uptimeSec: Math.round(process.uptime())
    }),
    getFonts: getSystemFonts
  });

  controlServer.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      try { app.quit(); } catch (e) {}
      return;
    }
    try { console.error('[dsh-hud] local server error:', err); } catch (e) {}
  });

  controlServer.listen(CONTROL_PORT, '127.0.0.1');
}

function bindDragIpcOnce() {
  ipcMain.removeAllListeners(CHANNELS.DRAG_MOVE);
  ipcMain.removeAllListeners(CHANNELS.DRAG_END);
  ipcMain.removeAllListeners(CHANNELS.DRAGGED_LEGACY);
  ipcMain.removeAllListeners(CHANNELS.PONG);

  ipcMain.on(CHANNELS.PONG, (_event, pingId) => {
    if (pingId && pingId === pendingPingId) {
      clearPendingPing();
    }
  });

  ipcMain.on(CHANNELS.DRAG_MOVE, (_event, pos) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return;
    const x = Math.round(pos.x);
    const y = Math.round(pos.y);
    mainWindow.setBounds({ x, y, width: WIN_WIDTH, height: WIN_HEIGHT });
    hudConfig.screenPosition = 'custom';
    hudConfig.customX = x;
    hudConfig.customY = y;
  });

  ipcMain.on(CHANNELS.DRAG_END, (_event, pos) => {
    const rawX = pos && typeof pos.x === 'number' ? pos.x : hudConfig.customX;
    const rawY = pos && typeof pos.y === 'number' ? pos.y : hudConfig.customY;
    if (typeof rawX === 'number' && Number.isFinite(rawX) && typeof rawY === 'number' && Number.isFinite(rawY)) {
      const clamped = clampToDisplays(rawX, rawY, WIN_WIDTH, WIN_HEIGHT, screen);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBounds(clamped);
      hudConfig.screenPosition = 'custom';
      hudConfig.customX = clamped.x;
      hudConfig.customY = clamped.y;
    }
    if (dragSaveTimer) {
      clearTimeout(dragSaveTimer);
      dragSaveTimer = null;
    }
    persistConfig();
  });

  ipcMain.on(CHANNELS.DRAGGED_LEGACY, (_event, pos) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return;
    const x = Math.round(pos.x);
    const y = Math.round(pos.y);
    mainWindow.setBounds({ x, y, width: WIN_WIDTH, height: WIN_HEIGHT });
    hudConfig.screenPosition = 'custom';
    hudConfig.customX = x;
    hudConfig.customY = y;
    scheduleDragSave();
  });
}

function createWindow() {
  rendererReady = false;
  clearPendingPing();
  const bounds = computeWindowBounds(hudConfig, screen, { width: WIN_WIDTH, height: WIN_HEIGHT });

  const win = new BrowserWindow({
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
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      paintWhenInitiallyHidden: true
    }
  });
  mainWindow = win;

  if (!displayListenersBound) {
    displayListenersBound = true;
    screen.on('display-removed', () => scheduleDisplayRecovery('display-removed'));
    screen.on('display-metrics-changed', () => scheduleDisplayRecovery('display-metrics-changed'));
    screen.on('display-added', () => scheduleDisplayRecovery('display-added'));
  }

  if (!systemListenersBound) {
    systemListenersBound = true;
    try {
      powerMonitor?.on?.('resume', () => schedulePowerRecovery('resume'));
      powerMonitor?.on?.('unlock-screen', () => schedulePowerRecovery('unlock-screen'));
    } catch (e) {}
    try {
      app.on('child-process-gone', (_event, details) => {
        if (isQuitting) return;
        const type = details?.type || 'unknown';
        const reason = details?.reason || 'unknown';
        hudLog(`child-process-gone type=${type} reason=${reason}`);
        if (type === 'GPU') {
          // On Windows, transparent BrowserWindows frequently lose DWM alpha composition after GPU reset
          surfaceGuard.requestRecreate('gpu-process-gone');
        }
      });
    } catch (e) {}
  }

  win.setAlwaysOnTop(true, 'screen-saver');
  try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) {}
  win.webContents.setBackgroundThrottling(false);

  win.once('ready-to-show', () => {
    if (mainWindow === win && !win.isDestroyed()) {
      win.showInactive();
      surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true });
    }
  });

  win.webContents.once('did-finish-load', () => {
    setTimeout(() => {
      if (mainWindow === win && !win.isDestroyed() && !win.isVisible()) {
        win.showInactive();
        surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true });
      }
    }, 300);
  });

  win.webContents.on('did-finish-load', () => {
    if (mainWindow !== win || win.isDestroyed()) return;
    rendererReady = true;
    applyIgnoreMouseEvents();
    surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true });
    try {
      win.webContents.send(CHANNELS.CONFIG_UPDATED, hudConfig);
    } catch (e) {}
    while (pendingPushedEvents.length > 0 && mainWindow === win && !win.isDestroyed()) {
      const queued = pendingPushedEvents.shift();
      forwardEventItem(queued);
    }
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    if (isQuitting || mainWindow !== win) return;
    const reason = details?.reason || 'unknown';
    hudLog(`render-process-gone reason=${reason} exitCode=${details?.exitCode}`);
    rendererReady = false;
    surfaceGuard.requestRecreate(`render-process-gone:${reason}`);
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    if (isQuitting || mainWindow !== win) return;
    hudLog(`did-fail-load code=${errorCode} desc=${errorDescription}`);
    rendererReady = false;
    surfaceGuard.requestRecreate(`did-fail-load:${errorCode}`);
  });

  win.on('unresponsive', () => {
    if (isQuitting || mainWindow !== win) return;
    hudLog('window unresponsive');
    if (unresponsiveTimer) clearTimeout(unresponsiveTimer);
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = null;
      if (!isQuitting && mainWindow === win) {
        surfaceGuard.requestRecreate('window-unresponsive');
      }
    }, 4000);
  });

  win.on('responsive', () => {
    if (unresponsiveTimer) {
      clearTimeout(unresponsiveTimer);
      unresponsiveTimer = null;
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      rendererReady = false;
      clearPendingPing();
    }
    if (unresponsiveTimer) {
      clearTimeout(unresponsiveTimer);
      unresponsiveTimer = null;
    }
  });

  win.loadFile(path.join(__dirname, 'index.html')).catch((err) => {
    hudLog(`loadFile failed: ${err?.message ?? err}`);
  });

  bindDragIpcOnce();
  startParentWatchdog();
  if (!PUSH_MODE) {
    startEventPolling();
  }
}

// ── Parent PID Watchdog ──────────────────────────────────────────────────────

function startParentWatchdog() {
  if (!PARENT_PID || parentWatchTimer) return;
  let missCount = 0;
  parentWatchTimer = setInterval(() => {
    if (isPidAlive(PARENT_PID)) {
      missCount = 0;
      return;
    }
    missCount += 1;
    if (missCount < 3) return;
    hudLog(`parent pid ${PARENT_PID} gone (${missCount} consecutive misses), quitting`);
    isQuitting = true;
    isPolling = false;
    clearInterval(parentWatchTimer);
    parentWatchTimer = null;
    try { app.quit(); } catch (e) {}
  }, 5000);
}

// ── DSH State Port Detection & Event Polling ─────────────────────────────────

let lastCounter = 0;
let lastWorkCounter = 0;
let lastNotifyCounter = 0;
let lastWaitingCounter = 0;
let lastPushedSeq = 0;
const pendingPushedEvents = [];
let isPolling = false;

function handlePushedEvent(item) {
  if (!item || typeof item !== 'object') return;
  if (!seqDeduper.accept(item)) return;
  if (typeof item.seq === 'number') {
    lastPushedSeq = item.seq;
    lastCounter = Math.max(lastCounter, item.seq);
  }
  const healthy = surfaceGuard.isWindowHealthy();
  if (healthy && rendererReady && !mainWindow.webContents.isLoadingMainFrame()) {
    forwardEventItem(item);
  } else {
    pendingPushedEvents.push(item);
    if (pendingPushedEvents.length > 50) {
      pendingPushedEvents.shift();
    }
    if (!healthy) {
      surfaceGuard.requestRecreate('pushed-event-unhealthy-window');
    }
  }
}

const ENV_DSH_PORT = parseInt(process.env.DSH_HUD_PORT || '0', 10) || 0;
let currentDshPort = ENV_DSH_PORT || 56150;
let activeEndpoint = '/dsh-hud/state';
let detectInFlight = null;

function listListeningPorts() {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const cmd = isWin
      ? 'netstat -ano | findstr 127.0.0.1 | findstr LISTENING'
      : 'lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null || ss -ltn 2>/dev/null';

    exec(cmd, { windowsHide: true, timeout: 4000 }, (_err, stdout) => {
      const ports = [];
      if (stdout) {
        const regex = isWin
          ? /127\.0\.0\.1:(\d+)/g
          : /(?:127\.0\.0\.1|\[::1\]|\*|\d+\.\d+\.\d+\.\d+)[:.](\d+)/g;
        let m;
        while ((m = regex.exec(stdout)) !== null) {
          const p = parseInt(m[1], 10);
          if (!Number.isFinite(p) || p === CONTROL_PORT) continue;
          if (!ports.includes(p)) ports.push(p);
        }
      }
      resolve(ports);
    });
  });
}

function isValidStatePayload(obj) {
  return Boolean(
    obj &&
    typeof obj === 'object' &&
    typeof obj.counter === 'number' &&
    obj.sections &&
    typeof obj.sections === 'object'
  );
}

function probeEndpoint(port, endpoint, timeout = 800) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    const req = http.get(`http://127.0.0.1:${port}${endpoint}`, { timeout }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return done(false);
      }
      const chunks = [];
      let total = 0;
      const MAX_PROBE_BYTES = 128 * 1024;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_PROBE_BYTES) {
          res.resume();
          req.destroy();
          return done(false);
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          done(isValidStatePayload(parsed));
        } catch (e) {
          done(false);
        }
      });
      res.on('error', () => done(false));
    });

    req.on('error', () => done(false));
    req.on('timeout', () => {
      req.destroy();
      done(false);
    });
  });
}

async function testPort(port) {
  if (await probeEndpoint(port, '/dsh-hud/state')) {
    activeEndpoint = '/dsh-hud/state';
    return true;
  }
  if (await probeEndpoint(port, '/dsh-pet-7340/state')) {
    activeEndpoint = '/dsh-pet-7340/state';
    return true;
  }
  return false;
}

/** Single-flight port detection mutex to prevent concurrent netstat/lsof storms. */
function detectDshPort() {
  if (detectInFlight) return detectInFlight;

  detectInFlight = (async () => {
    try {
      if (await testPort(currentDshPort)) return currentDshPort;

      const listed = await listListeningPorts();
      const ports = [];
      if (ENV_DSH_PORT) ports.push(ENV_DSH_PORT);
      for (const p of [56150, 58974, 52327, 3080]) {
        if (!ports.includes(p)) ports.push(p);
      }
      for (const p of listed) {
        if (!ports.includes(p)) ports.push(p);
      }

      for (const port of ports) {
        if (await testPort(port)) {
          currentDshPort = port;
          console.log(`[dsh-hud] state endpoint detected: 127.0.0.1:${port}${activeEndpoint}`);
          return port;
        }
      }
      return null;
    } finally {
      detectInFlight = null;
    }
  })();

  return detectInFlight;
}

function fetchState(since = 0) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(data);
    };

    const url = `http://127.0.0.1:${currentDshPort}${activeEndpoint}${since ? `?since=${since}&timeout=5000` : ''}`;
    const req = http.get(url, { timeout: 8000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          if (!isValidStatePayload(parsed)) {
            return finish(new Error('Invalid state payload'));
          }
          finish(null, parsed);
        } catch (e) {
          finish(e);
        }
      });
      res.on('error', (err) => finish(err));
    });
    req.on('error', (err) => finish(err));
    req.on('timeout', () => {
      req.destroy();
      finish(null, null);
    });
  });
}

async function startEventPolling() {
  if (isPolling) return;
  isPolling = true;

  let baselined = false;
  let consecutiveFailures = 0;

  while (isPolling) {
    try {
      const data = await fetchState(baselined ? lastCounter : 0);
      consecutiveFailures = 0;

      if (!baselined) {
        if (data) {
          if (data.counter) lastCounter = data.counter;
          if (data.sections?.workStatus?.counter) lastWorkCounter = data.sections.workStatus.counter;
          if (data.sections?.notify?.counter) lastNotifyCounter = data.sections.notify.counter;
          if (data.sections?.waitingStatus?.counter) lastWaitingCounter = data.sections.waitingStatus.counter;
          const initWaiting = data.sections?.waitingStatus?.data;
          if (initWaiting && initWaiting.count > 0 && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send(CHANNELS.EVENT, {
              type: 'waitingStatus',
              count: initWaiting.count,
              items: Array.isArray(initWaiting.items) ? initWaiting.items : [],
              timestamp: Date.now()
            });
          }
          baselined = true;
        }
        continue;
      }

      if (data && data.counter) {
        handleStateUpdate(data);
        lastCounter = Math.max(lastCounter, data.counter);
      }
    } catch (e) {
      baselined = false;
      consecutiveFailures += 1;

      if (PARENT_PID && !isPidAlive(PARENT_PID)) {
        isPolling = false;
        try { app.quit(); } catch (_err) {}
        return;
      }

      // Exponential backoff (1.5s -> 3s -> 6s -> max 10s) and single-flight port detection
      const delayMs = Math.min(10000, 1500 * Math.pow(1.6, Math.min(consecutiveFailures - 1, 5)));
      await detectDshPort();
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

function forwardEventItem(item) {
  if (!item) return;

  if (item.kind === 'testBubble' && item.payload) {
    if (!surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true })) {
      pendingPushedEvents.push(item);
      if (pendingPushedEvents.length > 50) pendingPushedEvents.shift();
      return;
    }
    try {
      mainWindow.webContents.send(CHANNELS.EVENT, item.payload);
    } catch (e) {
      surfaceGuard.requestRecreate('forward-test-send-failed');
    }
    return;
  }

  let ipcPayload = null;
  if (item.kind === 'workStatus' && item.payload?.state) {
    ipcPayload = {
      type: 'workStatus',
      state: item.payload.state,
      task: item.payload.task || null,
      timestamp: item.ts || Date.now()
    };
  } else if (item.kind === 'notify' && item.payload?.event) {
    const frameTs = Number(item.ts || 0);
    const isStale = frameTs > 0 && Date.now() - frameTs > 60 * 1000;
    if (!isStale) {
      ipcPayload = {
        type: 'notify',
        event: item.payload.event,
        timestamp: item.ts || Date.now()
      };
    }
  } else if (item.kind === 'waitingStatus' && item.payload) {
    ipcPayload = {
      type: 'waitingStatus',
      count: item.payload.count ?? 0,
      items: Array.isArray(item.payload.items) ? item.payload.items : [],
      timestamp: item.ts || Date.now()
    };
  }

  if (!ipcPayload) return;

  const nowTs = Date.now();
  const wasLongIdle = lastEventDeliveredAt > 0 && nowTs - lastEventDeliveredAt >= 5 * 60 * 1000;

  if (!surfaceGuard.ensureVisibleAndOnTop({ forceReassert: wasLongIdle })) {
    pendingPushedEvents.push(item);
    if (pendingPushedEvents.length > 50) pendingPushedEvents.shift();
    return;
  }

  try {
    mainWindow.webContents.send(CHANNELS.EVENT, ipcPayload);
    lastEventDeliveredAt = nowTs;
    if (wasLongIdle) {
      probeRendererLiveness('post-idle-event');
    }
  } catch (e) {
    pendingPushedEvents.push(item);
    if (pendingPushedEvents.length > 50) pendingPushedEvents.shift();
    surfaceGuard.requestRecreate('forward-send-failed');
  }
}

function handleStateUpdate(data) {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  // Prefer incremental event queue so rapid tool/call & tool/result bursts are never lost
  if (Array.isArray(data.events)) {
    for (const item of data.events) {
      if (typeof item.seq === 'number' && item.seq <= lastCounter) continue;
      forwardEventItem(item);
      if (item.kind === 'workStatus' && typeof item.seq === 'number') {
        lastWorkCounter = Math.max(lastWorkCounter, item.seq);
      } else if (item.kind === 'notify' && typeof item.seq === 'number') {
        lastNotifyCounter = Math.max(lastNotifyCounter, item.seq);
      } else if (item.kind === 'waitingStatus' && typeof item.seq === 'number') {
        lastWaitingCounter = Math.max(lastWaitingCounter, item.seq);
      }
    }
    return;
  }

  // Fallback for older /dsh-pet-7340/state endpoints without events[]
  const sections = data.sections || {};
  const workLeaf = sections.workStatus;
  const notifyLeaf = sections.notify;
  const waitingLeaf = sections.waitingStatus;

  if (waitingLeaf && typeof waitingLeaf.counter === 'number' && waitingLeaf.counter > lastWaitingCounter) {
    lastWaitingCounter = waitingLeaf.counter;
    const wData = waitingLeaf.data;
    if (wData) {
      mainWindow.webContents.send(CHANNELS.EVENT, {
        type: 'waitingStatus',
        count: wData.count ?? 0,
        items: Array.isArray(wData.items) ? wData.items : [],
        timestamp: Date.now()
      });
    }
  }

  if (workLeaf && typeof workLeaf.counter === 'number' && workLeaf.counter > lastWorkCounter) {
    lastWorkCounter = workLeaf.counter;
    const workData = workLeaf.data;
    if (workData && workData.state) {
      mainWindow.webContents.send(CHANNELS.EVENT, {
        type: 'workStatus',
        state: workData.state,
        task: workData.task || null,
        timestamp: Date.now()
      });
    }
  }

  if (notifyLeaf && typeof notifyLeaf.counter === 'number' && notifyLeaf.counter > lastNotifyCounter) {
    lastNotifyCounter = notifyLeaf.counter;
    const event = notifyLeaf.data?.event;
    const frameTs = Number(notifyLeaf.data?.ts || 0);
    const isStale = frameTs > 0 && Date.now() - frameTs > 60 * 1000;
    if (event && !isStale) {
      mainWindow.webContents.send(CHANNELS.EVENT, {
        type: 'notify',
        event,
        timestamp: Date.now()
      });
    }
  }
}

// 单实例锁：避免 DSH 重启或重复加载时拉起多个 HUD 进程抢占端口
const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    try {
      surfaceGuard.ensureVisibleAndOnTop({ forceReassert: true });
    } catch (e) {}
  });

  app.whenReady().then(() => {
    startLocalControlServer();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  isPolling = false;
  clearPendingPing();
  if (parentWatchTimer) {
    clearInterval(parentWatchTimer);
    parentWatchTimer = null;
  }
  if (displayDebounceTimer) {
    clearTimeout(displayDebounceTimer);
    displayDebounceTimer = null;
  }
  if (powerResumeTimer) {
    clearTimeout(powerResumeTimer);
    powerResumeTimer = null;
  }
  if (recreateTimer) {
    clearTimeout(recreateTimer);
    recreateTimer = null;
  }
  if (unresponsiveTimer) {
    clearTimeout(unresponsiveTimer);
    unresponsiveTimer = null;
  }
  if (dragSaveTimer) {
    clearTimeout(dragSaveTimer);
    dragSaveTimer = null;
    persistConfig();
  }
  try { controlServer?.close(); } catch (e) {}
});

app.on('window-all-closed', () => {
  if (isRecreatingWindow && !isQuitting) return;
  isPolling = false;
  if (process.platform !== 'darwin') app.quit();
});
