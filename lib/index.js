import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import http from 'http';
import { fileURLToPath } from 'url';
import { createInProcessHud } from './inprocess.js';
import { ensureElectronRuntime, runtimeDir, binPath, exeRelative } from './runtime-fetch.js';
import hudCore from './hud-core.cjs';

const {
  getControlPort,
  generateControlToken,
  readStoredControlToken,
  writeStoredControlToken,
  appendDiagnosticLog,
  createEventStore
} = hudCore;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let hudProcess = null;
let inProcessHud = null;
let hudEventPusher = null;
let hudSupervisor = null;
let activeControlToken = '';
const retiredTokenHistory = [];

// ── 启动计时探针 ────────────────────────────────────────────────────────────
const parsedSpawnDelay = process.env.DSH_HUD_SPAWN_DELAY_MS !== undefined
  ? Number(process.env.DSH_HUD_SPAWN_DELAY_MS)
  : NaN;
const SPAWN_DELAY_MS = Number.isFinite(parsedSpawnDelay) && parsedSpawnDelay >= 0
  ? parsedSpawnDelay
  : 3000;

function bootLog(message) {
  appendDiagnosticLog(message);
}

bootLog('module imported');

/** 在若干候选路径里挑第一个真实存在的 Electron 可执行文件。 */
function firstExisting(candidates) {
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch (e) {}
  }
  return null;
}

/**
 * 解析 Electron 运行时。优先级：
 *   1. 环境变量 DSH_HUD_ELECTRON 显式指定
 *   2. ~/.dsh/electron（共享运行时，按平台解析可执行路径）
 *   3. 本 profile 里安装的 electron 包
 *   4. 包自身 node_modules 里的 electron
 *   5. 当前进程本身就是 Electron（开发/standalone 场景）
 */
export function resolveElectron(_ctx) {
  const envOverride = process.env.DSH_HUD_ELECTRON;
  const relExe = exeRelative();

  const candidates = [
    envOverride,
    binPath(runtimeDir()),
    path.join(process.cwd(), 'node_modules', 'electron', 'dist', relExe),
    path.resolve(__dirname, '../node_modules/electron/dist', relExe),
    path.resolve(__dirname, '../../electron/dist', relExe)
  ];

  // 扫描 profile 的 .pnpm 目录，兼容 pnpm 的软链布局
  try {
    for (const base of [
      path.join(process.cwd(), 'node_modules', '.pnpm'),
      path.resolve(__dirname, '../../../node_modules/.pnpm')
    ]) {
      if (!fs.existsSync(base)) continue;
      for (const entry of fs.readdirSync(base)) {
        if (!entry.startsWith('electron@')) continue;
        candidates.push(path.join(base, entry, 'node_modules', 'electron', 'dist', relExe));
      }
    }
  } catch (e) {}

  const found = firstExisting(candidates);
  if (found) return found;

  // 当宿主本身就跑在 Electron 里，且 execPath 确实是一个独立的 electron 二进制
  if (process.versions && process.versions.electron && /electron(\.exe)?$/i.test(path.basename(process.execPath))) {
    return process.execPath;
  }

  return null;
}

function controlRequest(method, pathname, { port = getControlPort(), token = '', timeout = 600 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let hardTimer = null;
    const done = (code) => {
      if (settled) return;
      settled = true;
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      resolve(code);
    };

    const headers = { Connection: 'close' };
    if (token) headers['X-DSH-HUD-Token'] = token;

    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers, timeout, agent: false }, (res) => {
      res.on('error', () => done(0));
      res.resume();
      done(res.statusCode || 0);
    });
    hardTimer = setTimeout(() => {
      try { req.destroy(); } catch (e) {}
      done(0);
    }, timeout + 1000);
    hardTimer.unref?.();
    req.on('error', () => done(0));
    req.on('timeout', () => {
      req.destroy();
      done(0);
    });
    req.end();
  });
}

function defaultPostEventJson({ port, token, body, timeout = 1500 }) {
  return new Promise((resolve) => {
    let settled = false;
    let hardTimer = null;
    const done = (code) => {
      if (settled) return;
      settled = true;
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      resolve(code);
    };

    const raw = JSON.stringify(body);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(raw),
      Connection: 'close'
    };
    if (token) headers['X-DSH-HUD-Token'] = token;

    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/event', method: 'POST', headers, timeout, agent: false },
      (res) => {
        res.on('error', () => done(0));
        res.resume();
        done(res.statusCode || 0);
      }
    );
    hardTimer = setTimeout(() => {
      try { req.destroy(); } catch (e) {}
      done(0);
    }, timeout + 1000);
    hardTimer.unref?.();
    req.on('error', () => done(0));
    req.on('timeout', () => {
      req.destroy();
      done(0);
    });
    req.write(raw);
    req.end();
  });
}

export function createHudEventPusher({
  port = getControlPort(),
  getToken = () => '',
  maxQueue = 50,
  postJson = defaultPostEventJson,
  onDeliveryFailure = null
} = {}) {
  const queue = [];
  let inFlight = false;
  let retryTimer = null;
  let retryDelayMs = 350;
  let consecutiveFailures = 0;
  let disposed = false;

  const removeBatch = (batch) => {
    const sentSet = new Set(batch);
    for (let i = queue.length - 1; i >= 0; i--) {
      if (sentSet.has(queue[i])) {
        queue.splice(i, 1);
      }
    }
  };

  const scheduleRetry = () => {
    if (disposed || retryTimer || queue.length === 0) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(3000, Math.round(retryDelayMs * 1.6));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flushNow();
    }, delay);
    retryTimer.unref?.();
  };

  const flushNow = async () => {
    if (disposed || inFlight || queue.length === 0) return;
    inFlight = true;
    const batch = queue.slice();
    try {
      const status = await postJson({
        port,
        token: typeof getToken === 'function' ? getToken() : '',
        body: { items: batch }
      });
      if (disposed) return;
      if (status === 200) {
        removeBatch(batch);
        retryDelayMs = 350;
        consecutiveFailures = 0;
      } else if (status === 400 || status === 413) {
        // Drop poisoned / oversized batch instead of wedging delivery forever
        removeBatch(batch);
        retryDelayMs = 350;
      } else {
        consecutiveFailures += 1;
        try {
          onDeliveryFailure?.({ status, consecutiveFailures });
        } catch (_err) {}
        scheduleRetry();
      }
    } catch {
      if (!disposed) {
        consecutiveFailures += 1;
        try {
          onDeliveryFailure?.({ status: 0, consecutiveFailures });
        } catch (_err) {}
        scheduleRetry();
      }
    } finally {
      inFlight = false;
      if (!disposed && queue.length > 0 && !retryTimer) {
        if (retryDelayMs === 350) {
          void flushNow();
        } else {
          scheduleRetry();
        }
      }
    }
  };

  return {
    enqueue(item) {
      if (disposed || !item || typeof item !== 'object') return;
      queue.push(item);
      while (queue.length > maxQueue) {
        queue.shift();
      }
      void flushNow();
    },
    notifyReady() {
      if (disposed) return;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      retryDelayMs = 350;
      consecutiveFailures = 0;
      void flushNow();
    },
    dispose() {
      disposed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      queue.length = 0;
    },
    get pendingCount() {
      return queue.length;
    },
    get consecutiveFailures() {
      return consecutiveFailures;
    }
  };
}

/**
 * Supervises the detached HUD Electron process across long uptimes:
 * - Single-flight spawn lock (prevents duplicate concurrent Electron launches)
 * - Automatic respawn with exponential backoff & crash-loop protection on unexpected exit
 * - Throttled on-demand self-healing when event pushes fail (ECONNREFUSED / 401 token drift)
 */
export function createHudSupervisor({
  spawnHud,
  isRunning,
  baseBackoffMs = 1500,
  maxBackoffMs = 30_000,
  healthyWindowMs = 60_000,
  crashWindowMs = 60_000,
  maxRapidExits = 5,
  deliveryRecoveryCooldownMs = 10_000,
  now = Date.now,
  logger = null
} = {}) {
  let disposed = false;
  let spawnInFlight = null;
  let respawnTimer = null;
  let backoffMs = baseBackoffMs;
  let lastSpawnAt = 0;
  let lastDeliveryRecoveryAt = 0;
  let recentExits = [];

  const clearRespawnTimer = () => {
    if (respawnTimer) {
      clearTimeout(respawnTimer);
      respawnTimer = null;
    }
  };

  const ensure = ({ forceRetire = false, reason = 'initial' } = {}) => {
    if (disposed) return Promise.resolve(false);
    if (!forceRetire && isRunning?.()) return Promise.resolve(true);
    if (spawnInFlight) return spawnInFlight;

    clearRespawnTimer();
    lastSpawnAt = now();
    spawnInFlight = Promise.resolve()
      .then(() => spawnHud({ forceRetire, reason }))
      .then((ok) => Boolean(ok))
      .catch((err) => {
        logger?.warn?.(`[dsh-hud] HUD supervisor launch failed (${reason}): ${err?.message ?? err}`);
        return false;
      })
      .finally(() => {
        spawnInFlight = null;
      });
    return spawnInFlight;
  };

  const onProcessExit = ({ code = null, signal = null } = {}) => {
    if (disposed) return false;
    const ts = now();
    if (lastSpawnAt > 0 && ts - lastSpawnAt >= healthyWindowMs) {
      backoffMs = baseBackoffMs;
      recentExits = [];
    }
    recentExits = recentExits.filter((t) => ts - t < crashWindowMs);
    recentExits.push(ts);

    if (recentExits.length >= maxRapidExits) {
      bootLog(`auto-respawn paused after ${recentExits.length} rapid exits within ${crashWindowMs}ms`);
      logger?.warn?.('[dsh-hud] HUD 进程短时间内多次退出，已暂停自动拉起（下次新事件或设置页重连时会再次尝试恢复）');
      return false;
    }

    if (respawnTimer || spawnInFlight) return true;
    const delay = backoffMs;
    backoffMs = Math.min(maxBackoffMs, Math.round(backoffMs * 2));
    bootLog(`scheduling hud auto-respawn in ${delay}ms (exit code=${code} signal=${signal})`);
    respawnTimer = setTimeout(() => {
      respawnTimer = null;
      if (!disposed) {
        void ensure({ reason: 'auto-respawn' });
      }
    }, delay);
    respawnTimer.unref?.();
    return true;
  };

  const onDeliveryFailure = ({ status = 0, consecutiveFailures = 1 } = {}) => {
    if (disposed) return false;
    const forceRetire = status === 401;
    if (!forceRetire && (respawnTimer || spawnInFlight)) return false;
    const running = Boolean(isRunning?.());
    const shouldRecover = forceRetire
      ? consecutiveFailures >= 1
      : (!running || consecutiveFailures >= 2);
    if (!shouldRecover) return false;

    const ts = now();
    if (lastDeliveryRecoveryAt > 0 && ts - lastDeliveryRecoveryAt < deliveryRecoveryCooldownMs) {
      return false;
    }
    lastDeliveryRecoveryAt = ts;
    const reason = forceRetire ? 'delivery-401-token-mismatch' : `delivery-failed-${status}`;
    bootLog(`triggering hud recovery (${reason}, running=${running}, failures=${consecutiveFailures})`);
    void ensure({ forceRetire, reason });
    return true;
  };

  const nudgeRecovery = (reason = 'manual-nudge') => {
    if (disposed || isRunning?.() || respawnTimer || spawnInFlight) return false;
    const ts = now();
    if (lastDeliveryRecoveryAt > 0 && ts - lastDeliveryRecoveryAt < deliveryRecoveryCooldownMs) {
      return false;
    }
    lastDeliveryRecoveryAt = ts;
    bootLog(`nudging hud recovery (${reason})`);
    void ensure({ forceRetire: false, reason });
    return true;
  };

  const dispose = () => {
    disposed = true;
    clearRespawnTimer();
  };

  return {
    ensure,
    onProcessExit,
    onDeliveryFailure,
    nudgeRecovery,
    dispose,
    get isDisposed() { return disposed; }
  };
}

/** 请控制端口上的气泡窗口退出（用于启动前清理，以及插件卸载时释放文件占用） */
function sendQuit({ port = getControlPort(), token = activeControlToken || readStoredControlToken(), timeout = 700 } = {}) {
  return controlRequest('POST', '/api/quit', { port, token, timeout }).then((code) => code > 0);
}

/** 向旧气泡窗口发一次退出请求；true = 确实请走了 */
async function retireOldHud(ctx, { port = getControlPort(), oldToken = '', oldTokens = [] } = {}) {
  const probeTokens = [oldToken, ...oldTokens, activeControlToken, ...retiredTokenHistory, '']
    .filter((v, i, arr) => typeof v === 'string' && arr.indexOf(v) === i);
  let matchedToken = '';
  let alive = false;

  for (const tok of probeTokens) {
    const status = await controlRequest('GET', '/api/config', { port, token: tok, timeout: 600 });
    if (status === 200) {
      alive = true;
      matchedToken = tok;
      break;
    }
    if (status === 401) {
      alive = true;
    }
  }

  if (!alive) {
    if (isHudProcessRunning()) {
      try { hudProcess.kill(); } catch (e) {}
      hudProcess = null;
    }
    return false;
  }

  ctx.logger?.info?.('[dsh-hud] 检测到上一轮遗留的气泡窗口，正在让它退出以便加载新版本');
  const quitToken = matchedToken || oldToken || activeControlToken;
  await controlRequest('POST', '/api/quit', { port, token: quitToken, timeout: 600 });

  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const still = await controlRequest('GET', '/api/config', { port, token: quitToken, timeout: 300 });
    if (!still) {
      bootLog('old hud retired');
      ctx.logger?.info?.('[dsh-hud] 旧气泡窗口已退出');
      return true;
    }
  }

  if (isHudProcessRunning()) {
    bootLog('old hud did not quit via HTTP, terminating tracked child');
    try { hudProcess.kill(); } catch (e) {}
    hudProcess = null;
    await new Promise((r) => setTimeout(r, 300));
    const stillAfterKill = await controlRequest('GET', '/api/config', { port, token: quitToken, timeout: 300 });
    if (!stillAfterKill) {
      bootLog('old hud terminated');
      return true;
    }
  }

  ctx.logger?.warn?.('[dsh-hud] 旧气泡窗口没有响应退出请求，新窗口可能因端口占用而失败（可手动结束 electron.exe 后重启 DSH）');
  return false;
}

function isHudProcessRunning() {
  return Boolean(hudProcess && hudProcess.exitCode === null && !hudProcess.killed);
}

async function ensureHudRunning(
  ctx,
  {
    controlPort = getControlPort(),
    controlToken = '',
    oldToken = '',
    oldTokens = [],
    forceRetire = false,
    reason = 'initial',
    onReady = null,
    onExit = null
  } = {}
) {
  if (!forceRetire && isHudProcessRunning()) return true;
  bootLog(`spawn path enter (reason=${reason}, forceRetire=${forceRetire})`);

  const runtimeDirPath = path.resolve(__dirname, '../runtime');
  const mainScript = path.join(runtimeDirPath, 'main.js');
  if (!fs.existsSync(mainScript)) {
    bootLog('skipped: runtime/main.js missing');
    ctx.logger?.warn?.('[dsh-hud] runtime/main.js missing — HUD window skipped');
    return false;
  }

  let electronBin = resolveElectron(ctx);
  if (!electronBin) {
    bootLog('no electron found locally, provisioning runtime');
    try {
      electronBin = await ensureElectronRuntime({ logger: ctx.logger });
    } catch (err) {
      ctx.logger?.warn?.(`[dsh-hud] 自动获取 Electron 运行时失败：${err?.message ?? err}`);
      electronBin = null;
    }
  }

  if (!electronBin) {
    bootLog('skipped: no electron runtime');
    ctx.logger?.warn?.(
      '[dsh-hud] 未找到可用的 Electron 运行时，桌面气泡窗口无法启动。' +
      '可把 electron 放到 ~/.dsh/electron/，或用环境变量 DSH_HUD_ELECTRON 指定路径；' +
      '设置 DSH_HUD_ELECTRON_MIRROR 可换下载镜像。'
    );
    return false;
  }

  await retireOldHud(ctx, { port: controlPort, oldToken, oldTokens });

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.DSH_HUD_ELECTRON = electronBin;
  env.DSH_HUD_CONTROL_PORT = String(controlPort);
  if (controlToken) env.DSH_HUD_CONTROL_TOKEN = controlToken;
  env.DSH_HUD_PUSH_MODE = '1';
  env.DSH_HUD_PARENT_PID = String(process.pid);

  // 把宿主真实的 webServer 端口交给桌面窗口，省掉它自己满机器扫端口
  try {
    const port = ctx.webServer?.port;
    if (typeof port === 'number' && port > 0) env.DSH_HUD_PORT = String(port);
  } catch (e) {}

  try {
    const child = spawn(electronBin, [mainScript], {
      detached: true,
      stdio: 'ignore',
      env
    });
    hudProcess = child;

    child.on('error', (err) => {
      if (hudProcess === child) hudProcess = null;
      bootLog(`hud process error: ${err?.message ?? err}`);
      ctx.logger?.warn?.(`[dsh-hud] HUD process error: ${err?.message ?? err}`);
    });

    child.on('exit', (code, signal) => {
      const wasCurrent = hudProcess === child;
      if (wasCurrent) hudProcess = null;
      bootLog(`hud process exited code=${code} signal=${signal}`);
      if (code && code !== 0) {
        ctx.logger?.warn?.(`[dsh-hud] HUD process exited abnormally (code=${code}, signal=${signal})`);
      }
      if (wasCurrent && typeof onExit === 'function') {
        try { onExit({ code, signal }); } catch (_err) {}
      }
    });

    child.unref();
    bootLog(`hud spawned via ${electronBin}`);
    ctx.logger?.info?.(`[dsh-hud] HUD window launched via ${electronBin}`);

    if (typeof onReady === 'function') {
      void (async () => {
        for (let i = 0; i < 15; i++) {
          await new Promise((r) => setTimeout(r, 350));
          if (hudProcess !== child) return;
          const code = await controlRequest('GET', '/api/config', {
            port: controlPort,
            token: controlToken,
            timeout: 400
          });
          if (code === 200) {
            onReady();
            return;
          }
        }
      })();
    }
    return true;
  } catch (err) {
    hudProcess = null;
    bootLog(`spawn failed: ${err?.message ?? err}`);
    ctx.logger?.warn?.(`[dsh-hud] Failed to spawn HUD process: ${err?.message ?? err}`);
    return false;
  }
}

// ── 全局多会话事件队列与长轮询订阅 ──────────────────────────────────────────

const subscribers = new Set(); // Set<{ res, since, timer }>

function flushSubscribers() {
  for (const sub of subscribers) {
    clearTimeout(sub.timer);
    try {
      sub.res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      sub.res.end(JSON.stringify(eventStore.getState(sub.since)));
    } catch (e) {}
  }
  subscribers.clear();
}

const eventStore = createEventStore({
  maxEvents: 50,
  onEmit(item) {
    if (inProcessHud) {
      if (item.kind === 'workStatus') {
        inProcessHud.pushWorkStatus(item.payload.state, item.payload.task);
      } else if (item.kind === 'notify') {
        inProcessHud.pushNotify(item.payload.event);
      } else if (item.kind === 'waitingStatus') {
        inProcessHud.pushWaitingStatus(item.payload);
      }
    } else {
      hudEventPusher?.enqueue(item);
    }
    flushSubscribers();
  }
});

function resolveRequestSessionId(req) {
  return (
    req?.agent?.session?.id ||
    req?.agent?.sessionId ||
    req?.agent?.id ||
    req?.sessionId ||
    'default'
  );
}

export const name = 'dsh-hud';

// 宿主侧依赖：webServer 用于注册 /dsh-hud/state 与 /dsh-hud/control-info 路由，connection 用于访问鉴权
export const inject = ['webServer', 'connection'];

export function checkRequestAccess(req, requestRejection) {
  if (typeof requestRejection !== 'function') {
    return 503;
  }
  return requestRejection(req);
}

/**
 * Build request facts in the shape expected by `connection.admit(facts)` (DSH >= 0.2.3).
 */
export function buildAdmissionFacts(req) {
  const headers = req?.headers || {};
  const host = headers.host ?? 'localhost';
  const scheme = req?.socket?.encrypted === true ? 'https' : 'http';
  let url;
  try {
    url = new URL(req?.url ?? '/', `${scheme}://${host}`).href;
  } catch (_e) {
    url = `${scheme}://localhost/`;
  }
  return {
    method: req?.method ?? 'GET',
    headers,
    socket: req?.socket,
    url
  };
}

/**
 * Fail-closed access check across all supported DSH host generations:
 * - <= 0.2.2: `connection.requestRejection(req)`
 * - >= 0.3.0: `webServer.register({ auth: 'required' })` passes admitted `peer`
 * - >= 0.2.3 (or direct calls without `peer`): `connection.admit(facts)`
 */
export function checkRouteAccess(req, { requestRejection = null, admit = null, peer = undefined } = {}) {
  if (typeof requestRejection === 'function') {
    return checkRequestAccess(req, requestRejection);
  }
  if (peer !== undefined && peer !== null && typeof peer === 'object') {
    if (peer.signal?.aborted) {
      return 401;
    }
    return undefined;
  }
  if (typeof admit === 'function') {
    let answer;
    try {
      answer = admit(buildAdmissionFacts(req));
    } catch (_err) {
      return 403;
    }
    if (answer && typeof answer.rejection === 'number') {
      return answer.rejection;
    }
    if (!answer || !answer.peer) {
      return 403;
    }
    if (answer.peer.signal?.aborted) {
      return 401;
    }
    return undefined;
  }
  return 503;
}

export function registerHudRoutes(
  ctx,
  {
    controlPort,
    getControlToken,
    eventStore: store,
    subscribers: subs,
    onControlInfoRequest = null
  }
) {
  if (!ctx?.webServer || typeof ctx.webServer.register !== 'function') {
    return false;
  }

  const hasLegacyGate = typeof ctx?.connection?.requestRejection === 'function';
  const hasAdmit = typeof ctx?.connection?.admit === 'function';
  if (!hasLegacyGate && !hasAdmit) {
    try {
      ctx.logger?.warn?.('[dsh-hud] connection.requestRejection and connection.admit unavailable — HTTP routes not registered (fail-closed)');
    } catch (_e) {}
    return false;
  }

  // On DSH >= 0.2.3, `connection.admit` reads `connection.authentication` through the
  // calling Context; obtain a scoped child Context that declares `connection.authentication`
  // optionally so <= 0.2.2 hosts without that service still load cleanly.
  let authCtx = null;
  if (!hasLegacyGate && typeof ctx.inject === 'function') {
    try {
      ctx.effect(
        () => {
          const scope = ctx.inject(['connection', 'connection.authentication'], (scopedCtx) => {
            authCtx = scopedCtx;
            return () => {
              if (authCtx === scopedCtx) authCtx = null;
            };
          });
          return () => {
            authCtx = null;
            if (typeof scope?.dispose === 'function') {
              void Promise.resolve(scope.dispose()).catch(() => {});
            } else if (typeof scope === 'function') {
              scope();
            }
          };
        },
        'dsh-hud: connection auth scope'
      );
    } catch (_e) {}
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/dsh-hud',
    auth: 'required',
    handler: async (req, res, peer) => {
      const activeConn = authCtx?.connection ?? ctx.connection;
      const requestRejection = typeof ctx?.connection?.requestRejection === 'function'
        ? ctx.connection.requestRejection.bind(ctx.connection)
        : null;
      const admit = typeof activeConn?.admit === 'function'
        ? activeConn.admit.bind(activeConn)
        : null;
      const rejection = checkRouteAccess(req, { requestRejection, admit, peer });
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Forbidden' }));
        return;
      }

      let url;
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1');
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Bad URL' }));
        return;
      }

      if (url.pathname === '/dsh-hud/control-info' && req.method === 'GET') {
        try { onControlInfoRequest?.(); } catch (_e) {}
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({ port: controlPort, token: getControlToken() }));
        return;
      }

      if (url.pathname === '/dsh-hud/state' && req.method === 'GET') {
        const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
        const timeout = parseInt(url.searchParams.get('timeout') || '0', 10) || 0;

        if (since > 0 && since >= store.counter && timeout > 0) {
          const sub = { res, since, timer: null };
          sub.timer = setTimeout(() => {
            if (subs.has(sub)) {
              subs.delete(sub);
              try {
                res.writeHead(200, {
                  'Content-Type': 'application/json; charset=utf-8',
                  'Cache-Control': 'no-cache'
                });
                res.end(JSON.stringify(store.getState(since)));
              } catch (e) {}
            }
          }, Math.min(timeout, 15000));

          subs.add(sub);
          res.on('close', () => {
            clearTimeout(sub.timer);
            subs.delete(sub);
          });
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-cache'
        });
        res.end(JSON.stringify(store.getState(since)));
        return;
      }

      res.writeHead(404).end();
    }
  }), 'dsh-hud: internal state route');

  return true;
}

export function apply(ctx) {
  const controlPort = getControlPort();
  const previousActiveToken = activeControlToken;
  const previousStoredToken = readStoredControlToken();
  const previousTokens = [previousActiveToken, previousStoredToken]
    .filter((v, i, arr) => typeof v === 'string' && v.length > 0 && arr.indexOf(v) === i);
  for (const tok of previousTokens) {
    if (!retiredTokenHistory.includes(tok)) {
      retiredTokenHistory.push(tok);
      if (retiredTokenHistory.length > 6) retiredTokenHistory.shift();
    }
  }
  activeControlToken = process.env.DSH_HUD_CONTROL_TOKEN || generateControlToken();
  writeStoredControlToken(activeControlToken);

  // 1. 注册 HUD 自主 HTTP 路由：/dsh-hud/state 和 /dsh-hud/control-info
  try {
    registerHudRoutes(ctx, {
      controlPort,
      getControlToken: () => activeControlToken,
      eventStore,
      subscribers,
      onControlInfoRequest: () => {
        if (!inProcessHud) {
          hudSupervisor?.nudgeRecovery('control-info');
        }
      }
    });
  } catch (error) {
    try { ctx.logger?.warn?.(`[dsh-hud] state route register failed: ${error?.message ?? error}`); } catch (_e) {}
  }

  // 2. 独立监听全局 session/event（多会话隔离 + 环形队列）
  try {
    ctx.effect(() => {
      const dispose = ctx.on('session/event', (session, event) => {
        eventStore.handleSessionEvent(session, event);
      }, { global: true });
      return () => {
        dispose?.();
      };
    }, 'dsh-hud: standalone session watcher');
  } catch (error) {
    try { ctx.logger?.warn?.(`[dsh-hud] session watcher register failed: ${error?.message ?? error}`); } catch (_e) {}
  }

  // 2b. 透明观测 approval/request 与 user-questions/request waterfall（捕获等待批准/填写执行方向）
  try {
    ctx.effect(() => {
      const observeWaterfall = (req, next, startWait, { isTimedQuestion = false } = {}) => {
        let waitId = null;
        let finished = false;
        const signal = req?.signal;

        const finish = ({ keepContinued = false, force = false } = {}) => {
          if (finished) return;
          finished = true;
          try { signal?.removeEventListener?.('abort', onAbort); } catch (_e) {}
          if (!waitId) return;
          try {
            if (keepContinued) {
              eventStore.markWaitContinued(waitId);
            } else {
              eventStore.endWait(waitId, { force });
            }
          } catch (_e) {}
        };

        const onAbort = () => {
          finish({ force: true });
        };

        try {
          if (!signal?.aborted) {
            waitId = startWait(resolveRequestSessionId(req), req);
            signal?.addEventListener?.('abort', onAbort, { once: true });
          }
        } catch (_e) {
          waitId = null;
        }

        let result;
        try {
          result = next();
        } catch (err) {
          finish({ force: true });
          throw err;
        }

        Promise.resolve(result).then(
          (resolved) => {
            const keepContinued = Boolean(
              isTimedQuestion &&
              req?.wait?.timed === true &&
              resolved &&
              typeof resolved === 'object' &&
              resolved.pending === true
            );
            finish({ keepContinued, force: !keepContinued });
          },
          () => {
            finish({ force: true });
          }
        );

        return result;
      };

      const disposeApproval = ctx.on(
        'approval/request',
        (req, next) => observeWaterfall(
          req,
          next,
          (sid, payload) => eventStore.beginApprovalWait(sid, payload, { fromWaterfall: true })
        ),
        { prepend: true, global: true }
      );

      const disposeQuestions = ctx.on(
        'user-questions/request',
        (req, next) => observeWaterfall(
          req,
          next,
          (sid, payload) => eventStore.beginUserQuestionWait(sid, payload, { fromWaterfall: true }),
          { isTimedQuestion: true }
        ),
        { prepend: true, global: true }
      );

      return () => {
        try { disposeApproval?.(); } catch (_e) {}
        try { disposeQuestions?.(); } catch (_e) {}
      };
    }, 'dsh-hud: interaction wait watcher');
  } catch (error) {
    try { ctx.logger?.warn?.(`[dsh-hud] interaction wait watcher register failed: ${error?.message ?? error}`); } catch (_e) {}
  }

  // 3. 桌面气泡窗口：优先在本进程内开（桌面版零依赖），否则退回 spawn 独立 Electron
  bootLog('apply enter');
  try {
    ctx.effect(() => {
      try {
        inProcessHud = createInProcessHud({
          logger: ctx.logger,
          controlPort,
          controlToken: activeControlToken,
          oldToken: previousStoredToken
        });
      } catch (error) {
        inProcessHud = null;
        try { ctx.logger?.warn?.(`[dsh-hud] in-process HUD failed, falling back to spawn: ${error?.message ?? error}`); } catch (_e) {}
      }

      if (inProcessHud) {
        try { ctx.logger?.info?.('[dsh-hud] HUD window running in-process (no external Electron needed)'); } catch (_e) {}
        return () => {
          try { inProcessHud?.dispose(); } catch (_e) {}
          inProcessHud = null;
        };
      }

      hudSupervisor?.dispose();
      hudEventPusher?.dispose();

      let supervisor = null;
      supervisor = createHudSupervisor({
        isRunning: () => isHudProcessRunning(),
        logger: ctx.logger,
        spawnHud: ({ forceRetire, reason }) => ensureHudRunning(ctx, {
          controlPort,
          controlToken: activeControlToken,
          oldToken: previousStoredToken,
          oldTokens: previousTokens,
          forceRetire,
          reason,
          onReady: () => hudEventPusher?.notifyReady(),
          onExit: (info) => supervisor?.onProcessExit(info)
        })
      });
      hudSupervisor = supervisor;

      hudEventPusher = createHudEventPusher({
        port: controlPort,
        getToken: () => activeControlToken,
        onDeliveryFailure: (info) => supervisor?.onDeliveryFailure(info)
      });

      const timer = setTimeout(() => {
        void supervisor.ensure({ reason: 'initial' });
      }, SPAWN_DELAY_MS);
      bootLog(`apply done, hud spawn scheduled in ${SPAWN_DELAY_MS}ms`);

      return () => {
        clearTimeout(timer);
        supervisor.dispose();
        if (hudSupervisor === supervisor) hudSupervisor = null;
        hudEventPusher?.dispose();
        hudEventPusher = null;
        void sendQuit({ port: controlPort, token: activeControlToken });
      };
    }, 'dsh-hud: bubble window');
  } catch (error) {
    try { ctx.logger?.warn?.(`[dsh-hud] HUD effect register failed: ${error?.message ?? error}`); } catch (_e) {}
  }
}
