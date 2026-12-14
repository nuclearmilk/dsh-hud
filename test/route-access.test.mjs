import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import hudCore from '../lib/hud-core.cjs';
import { inject, checkRequestAccess, checkRouteAccess, buildAdmissionFacts, registerHudRoutes, createHudEventPusher, createHudSupervisor } from '../lib/index.js';

const { createEventStore, createControlServer, DEFAULT_CONFIG } = hudCore;

function createMockRes() {
  const res = new EventEmitter();
  res.statusCode = 0;
  res.headers = {};
  res.body = '';
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    Object.assign(res.headers, headers);
    return res;
  };
  res.end = (chunk = '') => {
    if (chunk !== undefined && chunk !== null) {
      res.body += String(chunk);
    }
  };
  return res;
}

function createRouteHarness({ rejection } = {}) {
  const registered = [];
  const logs = [];
  const ctx = {
    webServer: {
      register(entry) {
        registered.push(entry);
        return () => {};
      }
    },
    connection:
      rejection === 'missing'
        ? undefined
        : {
            requestRejection(req) {
              return typeof rejection === 'function' ? rejection(req) : rejection;
            }
          },
    effect(fn) {
      return fn();
    },
    logger: {
      warn(msg) {
        logs.push(msg);
      }
    }
  };

  const store = createEventStore({ maxEvents: 10 });
  const subscribers = new Set();
  const ok = registerHudRoutes(ctx, {
    controlPort: 56199,
    getControlToken: () => 'secret-hud-token',
    eventStore: store,
    subscribers
  });

  return { ok, registered, logs };
}

test('inject declares both webServer and connection', () => {
  assert.equal(Array.isArray(inject), true);
  assert.equal(inject.includes('webServer'), true);
  assert.equal(inject.includes('connection'), true);
});

test('checkRequestAccess and registerHudRoutes fail closed when connection.requestRejection is absent', () => {
  assert.equal(checkRequestAccess({ url: '/dsh-hud/state' }, null), 503);
  assert.equal(checkRequestAccess({ url: '/dsh-hud/state' }, undefined), 503);

  const { ok, registered, logs } = createRouteHarness({ rejection: 'missing' });
  assert.equal(ok, false);
  assert.equal(registered.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /fail-closed/);
});

test('HTTP routes enforce connection.requestRejection status (403/401) and never leak token or state', async () => {
  for (const status of [403, 401]) {
    const { ok, registered } = createRouteHarness({ rejection: status });
    assert.equal(ok, true);
    assert.equal(registered.length, 1);

    for (const pathname of ['/dsh-hud/control-info', '/dsh-hud/state']) {
      const res = createMockRes();
      await registered[0].handler({ url: pathname, method: 'GET', headers: {} }, res);
      assert.equal(res.statusCode, status);
      assert.equal(res.body.includes('secret-hud-token'), false);
      assert.equal(res.body.includes('56199'), false);
      assert.equal(res.body.includes('sections'), false);
    }
  }
});

test('HTTP routes serve control-info, state, and 404 when requestRejection admits the request', async () => {
  const { ok, registered } = createRouteHarness({ rejection: undefined });
  assert.equal(ok, true);
  assert.equal(registered.length, 1);
  const handler = registered[0].handler;

  const infoRes = createMockRes();
  await handler({ url: '/dsh-hud/control-info', method: 'GET', headers: {} }, infoRes);
  assert.equal(infoRes.statusCode, 200);
  assert.deepEqual(JSON.parse(infoRes.body), {
    port: 56199,
    token: 'secret-hud-token'
  });

  const stateRes = createMockRes();
  await handler({ url: '/dsh-hud/state', method: 'GET', headers: {} }, stateRes);
  assert.equal(stateRes.statusCode, 200);
  const stateJson = JSON.parse(stateRes.body);
  assert.equal(typeof stateJson.counter, 'number');
  assert.equal(typeof stateJson.sections, 'object');
  assert.equal(Array.isArray(stateJson.events), true);

  const notFoundRes = createMockRes();
  await handler({ url: '/dsh-hud/unknown', method: 'GET', headers: {} }, notFoundRes);
  assert.equal(notFoundRes.statusCode, 404);
});

test('createHudEventPusher buffers events while control server is offline and flushes in order once ready', async () => {
  const probeServer = net.createServer();
  await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
  const { port } = probeServer.address();
  await new Promise((resolve) => probeServer.close(resolve));

  const received = [];
  const pusher = createHudEventPusher({
    port,
    getToken: () => 'live-hud-token'
  });

  // Enqueue while no server is listening yet
  pusher.enqueue({ kind: 'workStatus', seq: 10, payload: { state: 'working', task: 'step 1' } });
  pusher.enqueue({ kind: 'waitingStatus', seq: 11, payload: { count: 1, items: [{ id: 'w1' }] } });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(pusher.pendingCount, 2);

  const server = createControlServer({
    token: 'live-hud-token',
    getConfig: () => ({ ...DEFAULT_CONFIG }),
    onConfigPatch: async () => ({ ...DEFAULT_CONFIG }),
    onEvent: (item) => {
      received.push(item);
    }
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  try {
    pusher.notifyReady();
    for (let i = 0; i < 30 && received.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(pusher.pendingCount, 0);
    assert.deepEqual(
      received.map((item) => item.seq),
      [10, 11]
    );

    pusher.dispose();
    pusher.enqueue({ kind: 'workStatus', seq: 12, payload: { state: 'idle' } });
    assert.equal(pusher.pendingCount, 0);
  } finally {
    pusher.dispose();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('createHudEventPusher preserves new events arriving during full-queue in-flight flush and reports delivery failures', async () => {
  let resolveFirst = null;
  const deliveredSeqs = [];
  const failures = [];
  let mode = 'defer-first';

  const pusher = createHudEventPusher({
    maxQueue: 3,
    postJson: async ({ body }) => {
      if (mode === 'defer-first') {
        mode = 'ok';
        await new Promise((r) => { resolveFirst = r; });
        for (const it of body.items) deliveredSeqs.push(it.seq);
        return 200;
      }
      if (mode === 'fail-401') {
        return 401;
      }
      if (mode === 'fail-413') {
        mode = 'ok';
        return 413;
      }
      for (const it of body.items) deliveredSeqs.push(it.seq);
      return 200;
    },
    onDeliveryFailure: (info) => failures.push(info)
  });

  try {
    // Item 1 starts in-flight immediately; enqueue 2, 3, 4, 5 while 1 is in flight (maxQueue=3 evicts 1 and 2!)
    pusher.enqueue({ kind: 'workStatus', seq: 1 });
    pusher.enqueue({ kind: 'workStatus', seq: 2 });
    pusher.enqueue({ kind: 'workStatus', seq: 3 });
    pusher.enqueue({ kind: 'workStatus', seq: 4 });
    pusher.enqueue({ kind: 'workStatus', seq: 5 });
    assert.equal(pusher.pendingCount, 3); // [3, 4, 5]

    // Finish first in-flight request (which only sent [1]) -> items 3, 4, 5 must NOT be spliced out!
    resolveFirst();
    for (let i = 0; i < 30 && pusher.pendingCount > 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(deliveredSeqs, [1, 3, 4, 5]);

    // 413 drops poisoned payload instead of blocking later items
    mode = 'fail-413';
    pusher.enqueue({ kind: 'workStatus', seq: 6 });
    for (let i = 0; i < 20 && pusher.pendingCount > 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(pusher.pendingCount, 0);

    // 401 notifies delivery failure callback
    mode = 'fail-401';
    pusher.enqueue({ kind: 'workStatus', seq: 7 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(failures.length >= 1, true);
    assert.equal(failures[0].status, 401);
  } finally {
    pusher.dispose();
  }
});

test('createHudSupervisor auto-respawns after unexpected exit, heals 401/offline delivery, and stops after dispose', async () => {
  let fakeNow = 100_000;
  let running = false;
  const spawnCalls = [];

  const sup = createHudSupervisor({
    isRunning: () => running,
    spawnHud: async ({ forceRetire, reason }) => {
      spawnCalls.push({ forceRetire, reason, at: fakeNow });
      running = true;
      return true;
    },
    baseBackoffMs: 25,
    maxBackoffMs: 100,
    healthyWindowMs: 5_000,
    crashWindowMs: 10_000,
    maxRapidExits: 3,
    deliveryRecoveryCooldownMs: 2_000,
    now: () => fakeNow
  });

  try {
    // Initial spawn
    await sup.ensure({ reason: 'initial' });
    assert.equal(spawnCalls.length, 1);
    assert.equal(running, true);

    // Unexpected crash -> auto-respawns after backoff
    running = false;
    assert.equal(sup.onProcessExit({ code: 1, signal: null }), true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(spawnCalls.length, 2);
    assert.equal(spawnCalls[1].reason, 'auto-respawn');
    assert.equal(running, true);

    // 401 token mismatch while process still appears alive -> triggers forceRetire recovery
    fakeNow += 3_000;
    assert.equal(sup.onDeliveryFailure({ status: 401, consecutiveFailures: 1 }), true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(spawnCalls.length, 3);
    assert.equal(spawnCalls[2].forceRetire, true);

    // Rapid crash loop hits maxRapidExits and pauses auto-respawn
    running = false;
    sup.onProcessExit({ code: 1 });
    sup.onProcessExit({ code: 1 });
    assert.equal(sup.onProcessExit({ code: 1 }), false);

    // Deliberate dispose prevents any future respawn
    sup.dispose();
    running = false;
    assert.equal(sup.onProcessExit({ code: 0 }), false);
    assert.equal(sup.onDeliveryFailure({ status: 0, consecutiveFailures: 5 }), false);
    assert.equal(sup.nudgeRecovery('control-info'), false);
  } finally {
    sup.dispose();
  }
});

test('registerHudRoutes supports DSH >= 0.2.3/0.3.0 connection.admit and WebServer auth:required peer', async () => {
  const registered = [];
  const admittedFacts = [];
  const ctx = {
    webServer: {
      register(entry) {
        registered.push(entry);
        return () => {};
      }
    },
    connection: {
      admit() {
        throw new Error('cannot get property "connection.authentication" without inject');
      }
    },
    inject(deps, cb) {
      assert.deepEqual(deps, ['connection', 'connection.authentication']);
      const scopedCtx = {
        connection: {
          admit(facts) {
            admittedFacts.push(facts);
            if (facts.headers['x-reject'] === '401') return { rejection: 401 };
            if (facts.headers.origin === 'https://evil.example') return { rejection: 403 };
            return { peer: { principal: { kind: 'owner' }, signal: { aborted: false } } };
          }
        }
      };
      const cleanup = cb(scopedCtx);
      return { dispose: () => cleanup?.() };
    },
    effect(fn) {
      return fn();
    },
    logger: { warn() {} }
  };

  const store = createEventStore({ maxEvents: 10 });
  const ok = registerHudRoutes(ctx, {
    controlPort: 56199,
    getControlToken: () => 'secret-hud-token',
    eventStore: store,
    subscribers: new Set()
  });

  assert.equal(ok, true);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].auth, 'required');
  const handler = registered[0].handler;

  // 1. DSH 0.3.0 WebServer passes admitted peer directly
  const peerRes = createMockRes();
  await handler(
    { url: '/dsh-hud/control-info', method: 'GET', headers: { host: '127.0.0.1:63554' } },
    peerRes,
    { principal: { kind: 'owner' }, signal: { aborted: false } }
  );
  assert.equal(peerRes.statusCode, 200);
  assert.deepEqual(JSON.parse(peerRes.body), { port: 56199, token: 'secret-hud-token' });

  // 2. Aborted peer is rejected 401
  const abortedPeerRes = createMockRes();
  await handler(
    { url: '/dsh-hud/control-info', method: 'GET', headers: {} },
    abortedPeerRes,
    { principal: { kind: 'owner' }, signal: { aborted: true } }
  );
  assert.equal(abortedPeerRes.statusCode, 401);

  // 3. Without peer (0.2.3 style), falls back to scoped connection.admit(facts)
  const deniedRes = createMockRes();
  await handler({ url: '/dsh-hud/state', method: 'GET', headers: { host: '127.0.0.1:5000', 'x-reject': '401' } }, deniedRes);
  assert.equal(deniedRes.statusCode, 401);

  const crossOriginRes = createMockRes();
  await handler({ url: '/dsh-hud/state', method: 'GET', headers: { host: '127.0.0.1:5000', origin: 'https://evil.example' } }, crossOriginRes);
  assert.equal(crossOriginRes.statusCode, 403);

  const admitRes = createMockRes();
  await handler({ url: '/dsh-hud/control-info', method: 'GET', headers: { host: '127.0.0.1:5000' } }, admitRes);
  assert.equal(admitRes.statusCode, 200);
  assert.equal(admittedFacts[admittedFacts.length - 1].url, 'http://127.0.0.1:5000/dsh-hud/control-info');
});

test('checkRouteAccess and buildAdmissionFacts fail closed on missing or throwing admit', () => {
  assert.equal(checkRouteAccess({ url: '/dsh-hud/state' }, {}), 503);
  assert.equal(checkRouteAccess({ url: '/dsh-hud/state' }, { admit: () => { throw new Error('boom'); } }), 403);
  assert.equal(checkRouteAccess({ url: '/dsh-hud/state' }, { admit: () => undefined }), 403);
  assert.equal(
    checkRouteAccess({ url: '/dsh-hud/state' }, { admit: () => ({ peer: { signal: { aborted: true } } }) }),
    401
  );
  const facts = buildAdmissionFacts({ method: 'GET', url: '/dsh-hud/control-info', headers: { host: '127.0.0.1:63554' } });
  assert.equal(facts.url, 'http://127.0.0.1:63554/dsh-hud/control-info');
});
