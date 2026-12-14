import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import hudCore from '../lib/hud-core.cjs';

const {
  DEFAULT_CONFIG,
  sanitizeConfigPatch,
  loadConfig,
  computeWindowBounds,
  clampToDisplays,
  createControlServer,
  createEventStore,
  createSeqDeduper,
  createWindowSurfaceGuard,
  cleanFontName
} = hudCore;

function makeTempDir(prefix = 'dsh-hud-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpReq({ port, method = 'GET', pathname = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('sanitizeConfigPatch validates whitelist, clamps numbers, and blocks CSS/XSS injection', () => {
  const clean = sanitizeConfigPatch({
    unknownField: 'should-be-dropped',
    __proto__: { polluted: true },
    allRight: false,
    bubbleOpacity: 999,
    fontSize: 4,
    duration: 500,
    runningIdleTimeoutMin: 0,
    screenPosition: 'left',
    bubbleTheme: 'dark',
    avatarColor: '#aBc123',
    avatarGradient: 'linear-gradient(135deg, #a78bfa, #c084fc)',
    customAvatar: 'data:image/png;base64,iVBORw0KGgo=',
    fontFamily: 'Microsoft YaHei"; background:url(javascript:alert(1))'
  });

  assert.equal('unknownField' in clean, false);
  assert.equal(clean.allRight, false);
  assert.equal(clean.bubbleOpacity, 100);
  assert.equal(clean.fontSize, 12);
  assert.equal(clean.duration, 1000);
  assert.equal(clean.runningIdleTimeoutMin, 1);
  assert.equal(clean.screenPosition, 'left');
  assert.equal(clean.bubbleTheme, 'dark');
  assert.equal(clean.avatarColor, '#aBc123');
  assert.equal(clean.customAvatar, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(clean.fontFamily.includes('"'), false);
  assert.equal(clean.fontFamily.includes(';'), false);
  assert.equal(clean.fontFamily.includes('('), false);

  // Reject unsafe avatar schemes (SVG, javascript, http, CSS breakouts)
  const unsafe = sanitizeConfigPatch({
    customAvatar: 'data:image/svg+xml;base64,PHN2Zz4=',
    avatarColor: 'red; background:url(x)',
    avatarGradient: 'url(https://evil.example/x.png)',
    screenPosition: 'invalid-pos'
  });
  assert.equal('customAvatar' in unsafe, false);
  assert.equal('avatarColor' in unsafe, false);
  assert.equal('avatarGradient' in unsafe, false);
  assert.equal('screenPosition' in unsafe, false);
});

test('loadConfig migrates legacy config and persists it to target path', () => {
  const tmp = makeTempDir();
  try {
    const target = path.join(tmp, 'target', 'dsh-hud-config.json');
    const legacy = path.join(tmp, 'legacy', 'config.json');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, JSON.stringify({ bubbleTheme: 'dark', bubbleOpacity: 60 }), 'utf-8');

    const { config, configPath } = loadConfig({ configPath: target, legacyPaths: [legacy] });
    assert.equal(configPath, target);
    assert.equal(config.bubbleTheme, 'dark');
    assert.equal(config.bubbleOpacity, 60);
    assert.equal(config.fontSize, DEFAULT_CONFIG.fontSize);

    // Must have persisted the migrated file
    assert.equal(fs.existsSync(target), true);
    const saved = JSON.parse(fs.readFileSync(target, 'utf-8'));
    assert.equal(saved.bubbleTheme, 'dark');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('computeWindowBounds respects workArea x/y offsets and clamps unplugged monitor coords', () => {
  // Primary display with a left taskbar of width 80 and top bar of height 40
  const mockScreen = {
    getPrimaryDisplay: () => ({
      workArea: { x: 80, y: 40, width: 1840, height: 1000 }
    }),
    getAllDisplays: () => [
      { workArea: { x: 80, y: 40, width: 1840, height: 1000 } }
    ]
  };

  const leftBounds = computeWindowBounds({ screenPosition: 'left' }, mockScreen);
  assert.equal(leftBounds.x, 80 + 16);
  assert.equal(leftBounds.y, Math.round(40 + (1000 - 680) / 2));

  const rightBounds = computeWindowBounds({ screenPosition: 'right' }, mockScreen);
  assert.equal(rightBounds.x, 80 + 1840 - 380 - 16);

  // Saved coordinate on an unplugged second monitor at x=3200, y=500 -> clamped onto active display
  const clamped = computeWindowBounds(
    { screenPosition: 'custom', customX: 3200, customY: 500 },
    mockScreen
  );
  assert.equal(clamped.x, 80 + 1840 - 380);
  assert.equal(clamped.y, 40 + 1000 - 680);

  // Two monitors: coordinate on second monitor stays on second monitor
  const dualScreen = {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    getAllDisplays: () => [
      { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
      { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }
    ]
  };
  const onSecond = clampToDisplays(2400, 200, 380, 680, dualScreen);
  assert.equal(onSecond.x, 2400);
  assert.equal(onSecond.y, 200);
});

test('createControlServer enforces Origin allowlist, token auth, body limit, and test-bubble', async () => {
  let cfg = { ...DEFAULT_CONFIG };
  let testBubbleCalls = [];
  let quitCalls = 0;
  const token = 'a'.repeat(64);

  const server = createControlServer({
    token,
    getConfig: () => cfg,
    onConfigPatch: (patch) => {
      cfg = { ...cfg, ...patch };
      return cfg;
    },
    onTestBubble: (payload) => testBubbleCalls.push(payload),
    onQuit: () => { quitCalls += 1; },
    getFonts: async () => ['Arial', 'Consolas'],
    maxBodyBytes: 1024
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // Disallowed web origin -> 403
    const evil = await httpReq({
      port,
      method: 'POST',
      pathname: '/api/quit',
      headers: { Origin: 'https://evil.example', 'X-DSH-HUD-Token': token }
    });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers['access-control-allow-origin'], undefined);
    assert.equal(quitCalls, 0);

    // Missing token -> 401
    const noTok = await httpReq({
      port,
      method: 'GET',
      pathname: '/api/config',
      headers: { Origin: 'http://127.0.0.1:56150' }
    });
    assert.equal(noTok.status, 401);
    assert.equal(noTok.headers['access-control-allow-origin'], 'http://127.0.0.1:56150');

    // DSH Desktop renderer custom scheme origin (dsh-app://app) -> 200
    const dshAppRes = await httpReq({
      port,
      method: 'GET',
      pathname: '/api/config',
      headers: { Origin: 'dsh-app://app', 'X-DSH-HUD-Token': token }
    });
    assert.equal(dshAppRes.status, 200);
    assert.equal(dshAppRes.headers['access-control-allow-origin'], 'dsh-app://app');

    // Valid token + loopback origin -> 200
    const patchRes = await httpReq({
      port,
      method: 'POST',
      pathname: '/api/config',
      headers: {
        Origin: 'http://localhost:3000',
        'Content-Type': 'application/json',
        'X-DSH-HUD-Token': token
      },
      body: JSON.stringify({ bubbleTheme: 'dark', bubbleOpacity: 75, unknownKey: 123 })
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.headers['access-control-allow-origin'], 'http://localhost:3000');
    assert.equal(patchRes.json.config.bubbleTheme, 'dark');
    assert.equal(patchRes.json.config.bubbleOpacity, 75);
    assert.equal('unknownKey' in patchRes.json.config, false);

    // Oversized body -> 413 with Connection: close
    const tooBig = await httpReq({
      port,
      method: 'POST',
      pathname: '/api/config',
      headers: {
        'Content-Type': 'application/json',
        'X-DSH-HUD-Token': token
      },
      body: JSON.stringify({ runningText: 'x'.repeat(2000) })
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.headers.connection, 'close');

    // Test bubble endpoint
    const tb = await httpReq({
      port,
      method: 'POST',
      pathname: '/api/test-bubble',
      headers: {
        'Content-Type': 'application/json',
        'X-DSH-HUD-Token': token
      },
      body: JSON.stringify({ text: 'Hello preview ✨' })
    });
    assert.equal(tb.status, 200);
    assert.equal(testBubbleCalls.length, 1);
    assert.equal(testBubbleCalls[0].text, 'Hello preview ✨');

    // Authorized quit
    const q = await httpReq({
      port,
      method: 'POST',
      pathname: '/api/quit',
      headers: { 'X-DSH-HUD-Token': token }
    });
    assert.equal(q.status, 200);
    assert.equal(quitCalls, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('createEventStore isolates concurrent sessions and preserves rapid bursts in ring buffer', () => {
  const store = createEventStore({ maxEvents: 10, initialSeq: 100 });

  // Session A starts
  store.handleSessionEvent({ id: 'sess-a' }, { type: 'turn/start' });
  const afterStart = store.counter;
  assert.equal(store.activeCount, 1);

  // Session B (sub-agent) starts concurrently
  store.handleSessionEvent({ id: 'sess-b' }, { type: 'turn/start' });
  assert.equal(store.activeCount, 2);

  // Rapid burst on A and B
  store.handleSessionEvent({ id: 'sess-a' }, { type: 'tool/call', data: { name: 'read_file' } });
  store.handleSessionEvent({ id: 'sess-a' }, { type: 'tool/result' });
  store.handleSessionEvent({ id: 'sess-a' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'Result from A' }] } }
  });
  store.handleSessionEvent({ id: 'sess-b' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'Result from B' }] } }
  });

  // Session B finishes FIRST: must NOT emit idle because Session A is still active!
  const bEnd = store.handleSessionEvent({ id: 'sess-b' }, { type: 'turn/end', data: { reason: 'done' } });
  assert.equal(store.activeCount, 1);
  assert.equal(bEnd.some((e) => e.kind === 'workStatus' && e.payload.state === 'idle'), false);
  assert.equal(bEnd.length, 1);
  assert.equal(bEnd[0].payload.event.data.text, 'Result from B');

  // Session A finishes: NOW idle is emitted AND A's text was not clobbered by B
  const aEnd = store.handleSessionEvent({ id: 'sess-a' }, { type: 'turn/end', data: { reason: 'done' } });
  assert.equal(store.activeCount, 0);
  assert.equal(aEnd.some((e) => e.kind === 'workStatus' && e.payload.state === 'idle'), true);
  const aNotify = aEnd.find((e) => e.kind === 'notify');
  assert.equal(aNotify.payload.event.data.text, 'Result from A');

  // Incremental delta since `afterStart` returns every single intermediate event in order
  const state = store.getState(afterStart);
  assert.equal(state.events.length, 6);
  assert.deepEqual(
    state.events.map((e) => (e.kind === 'workStatus' ? e.payload.state : 'notify')),
    ['busy', 'working', 'result', 'notify', 'idle', 'notify']
  );

  // Ring buffer caps at maxEvents (10)
  for (let i = 0; i < 20; i++) {
    store.pushWorkStatus('working', `step-${i}`);
  }
  const capped = store.getState(1);
  assert.equal(capped.events.length, 10);
  assert.equal(capped.events[9].payload.task, 'step-19');
});

test('createEventStore auto-expires stale abandoned sessions so idle is not permanently blocked', () => {
  let fakeNow = 10_000;
  const store = createEventStore({
    maxEvents: 20,
    initialSeq: 200,
    sessionStaleMs: 60_000,
    now: () => fakeNow
  });

  // Orphaned session starts and crashes without turn/end
  store.handleSessionEvent({ id: 'crashed-sess' }, { type: 'turn/start' });
  assert.equal(store.activeCount, 1);

  // Advance clock past sessionStaleMs
  fakeNow += 61_000;
  assert.equal(store.activeCount, 0);

  // Subsequent healthy session runs and finishes -> MUST emit idle
  store.handleSessionEvent({ id: 'healthy-sess' }, { type: 'turn/start' });
  assert.equal(store.activeCount, 1);
  const endEvents = store.handleSessionEvent({ id: 'healthy-sess' }, { type: 'turn/end', data: { reason: 'done' } });
  assert.equal(store.activeCount, 0);
  assert.equal(endEvents.some((e) => e.kind === 'workStatus' && e.payload.state === 'idle'), true);
});

test('cleanFontName filters PowerShell metadata properties and style suffixes', () => {
  assert.equal(cleanFontName('PSPath'), '');
  assert.equal(cleanFontName('PSChildName'), '');
  assert.equal(cleanFontName('@SimSun (TrueType)'), '');
  assert.equal(cleanFontName('Microsoft YaHei Bold (TrueType)'), 'Microsoft YaHei');
});

test('sanitizeConfigPatch and /api/test-bubble support waiting reminder options and preview mode', async () => {
  const clean = sanitizeConfigPatch({ showWaitingBubble: false, waitingSound: true });
  assert.equal(clean.showWaitingBubble, false);
  assert.equal(clean.waitingSound, true);

  let cfg = { ...DEFAULT_CONFIG };
  const testBubbleCalls = [];
  const token = 'b'.repeat(64);
  const server = createControlServer({
    token,
    getConfig: () => cfg,
    onConfigPatch: (patch) => {
      cfg = { ...cfg, ...patch };
      return cfg;
    },
    onTestBubble: (payload) => testBubbleCalls.push(payload),
    getFonts: async () => ['Arial']
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const res = await httpReq({
      port,
      method: 'POST',
      pathname: '/api/test-bubble',
      headers: { 'Content-Type': 'application/json', 'X-DSH-HUD-Token': token },
      body: JSON.stringify({ mode: 'waiting_approval', text: 'bash：需要审批' })
    });
    assert.equal(res.status, 200);
    assert.equal(testBubbleCalls.length, 1);
    assert.equal(testBubbleCalls[0].mode, 'waiting_approval');
    assert.equal(testBubbleCalls[0].text, 'bash：需要审批');

    const fallbackMode = await httpReq({
      port,
      method: 'POST',
      pathname: '/api/test-bubble',
      headers: { 'Content-Type': 'application/json', 'X-DSH-HUD-Token': token },
      body: JSON.stringify({ mode: 'unknown_mode' })
    });
    assert.equal(fallbackMode.status, 200);
    assert.equal(testBubbleCalls[1].mode, 'preview');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('createEventStore tracks approval/asked + waterfall dedup and clears on approval/decided', () => {
  let fakeNow = 1000;
  const store = createEventStore({ maxEvents: 30, initialSeq: 10, now: () => fakeNow });

  store.handleSessionEvent({ id: 'sess-1' }, { type: 'turn/start' });
  store.handleSessionEvent({ id: 'sess-1' }, {
    type: 'approval/asked',
    data: { id: 'appr-1', toolName: 'bash', callId: 'call-1', reason: '需要执行 npm test' }
  });

  assert.equal(store.waitingCount, 1);
  let state = store.getState(0);
  assert.equal(state.sections.waitingStatus.data.count, 1);
  assert.equal(state.sections.waitingStatus.data.items[0].kind, 'approval');
  assert.match(state.sections.waitingStatus.data.items[0].detail, /bash：需要执行 npm test/);

  // Waterfall arrives for the same approval call -> must deduplicate instead of counting 2
  fakeNow += 50;
  const waitId = store.beginApprovalWait('sess-1', {
    toolName: 'bash',
    callId: 'call-1',
    displayReason: { en: 'Run tests', 'zh-CN': '运行测试套件' }
  }, { fromWaterfall: true });
  assert.equal(store.waitingCount, 1);
  state = store.getState(0);
  assert.match(state.sections.waitingStatus.data.items[0].detail, /运行测试套件/);

  // Waterfall finish or approval/decided clears the wait
  store.handleSessionEvent({ id: 'sess-1' }, {
    type: 'approval/decided',
    data: { id: 'appr-1', outcome: 'allowed-once' }
  });
  store.endWait(waitId);
  assert.equal(store.waitingCount, 0);
  assert.equal(store.getState(0).sections.waitingStatus.data.count, 0);
});

test('createEventStore classifies user-question intents (approval, plan-review, input) and deduplicates tool/call', () => {
  let fakeNow = 2000;
  const store = createEventStore({ maxEvents: 30, initialSeq: 20, now: () => fakeNow });

  // 1. ask_user_question tool/call must NOT emit misleading working status
  const tcEvents = store.handleSessionEvent({ id: 'sess-q' }, {
    type: 'tool/call',
    data: {
      name: 'ask_user_question',
      callId: 'call-q1',
      arguments: JSON.stringify({
        questions: [{ id: 'q1', header: '执行方式', question: '请选择数据库迁移策略', options: [] }]
      })
    }
  });
  assert.equal(tcEvents.some((e) => e.kind === 'workStatus'), false);
  assert.equal(store.waitingCount, 1);
  assert.equal(store.getState(0).sections.waitingStatus.data.items[0].kind, 'input');

  // Matching waterfall merges with tool/call wait
  const qWaitId = store.beginUserQuestionWait('sess-q', {
    wait: { callId: 'call-q1' },
    questions: [
      { id: 'q1', header: '执行方式', question: '请选择数据库迁移策略' },
      { id: 'q2', header: '回滚', question: '是否开启备份' }
    ]
  }, { fromWaterfall: true });
  assert.equal(store.waitingCount, 1);
  assert.match(store.getState(0).sections.waitingStatus.data.items[0].detail, /共 2 项/);
  store.endWait(qWaitId, { force: true });
  assert.equal(store.waitingCount, 0);

  // 2. approval intent via userQuestions
  const aWaitId = store.beginUserQuestionWait('sess-q', {
    questions: [{
      id: 'perm-1',
      question: 'Allow write?',
      intent: {
        kind: 'approval',
        approve: 'Allow',
        reject: 'Deny',
        subject: { name: 'filesystem' },
        display: { question: { en: 'Allow file write', 'zh-CN': '允许写入配置文件' } }
      }
    }]
  }, { fromWaterfall: true });
  assert.equal(store.getState(0).sections.waitingStatus.data.items[0].kind, 'approval');
  assert.match(store.getState(0).sections.waitingStatus.data.items[0].detail, /filesystem：允许写入配置文件/);
  store.endWait(aWaitId, { force: true });

  // 3. exit_plan_mode tool/call + plan-review intent
  const planEvents = store.handleSessionEvent({ id: 'sess-q' }, {
    type: 'tool/call',
    data: { name: 'exit_plan_mode', callId: 'call-plan' }
  });
  assert.equal(planEvents.some((e) => e.kind === 'workStatus'), false);
  assert.equal(store.getState(0).sections.waitingStatus.data.items[0].kind, 'plan');
  const pWaitId = store.beginUserQuestionWait('sess-q', {
    wait: { callId: 'call-plan' },
    questions: [{
      id: 'plan-review',
      question: '请确认重构方案并批准执行',
      intent: { kind: 'plan-review', approve: 'Approve' }
    }]
  }, { fromWaterfall: true });
  assert.equal(store.waitingCount, 1);
  assert.match(store.getState(0).sections.waitingStatus.data.items[0].detail, /重构方案/);
  store.endWait(pWaitId, { force: true });
  assert.equal(store.waitingCount, 0);
});

test('createEventStore keeps timed pending ask_user_question alive across tool/result and turn/end until user-question-reply', () => {
  const store = createEventStore({ maxEvents: 40, initialSeq: 30 });

  store.handleSessionEvent({ id: 'sess-t' }, { type: 'turn/start' });
  store.handleSessionEvent({ id: 'sess-t' }, {
    type: 'tool/call',
    data: {
      name: 'ask_user_question',
      callId: 'call-timed-1',
      arguments: JSON.stringify({
        questions: [{ id: 'dir', header: '执行方向', question: '接下来想优先修哪一块？' }]
      })
    }
  });
  const waitId = store.beginUserQuestionWait('sess-t', {
    wait: { callId: 'call-timed-1', timed: true },
    questions: [{ id: 'dir', header: '执行方向', question: '接下来想优先修哪一块？' }]
  }, { fromWaterfall: true });

  // Foreground timed wait expires -> tool/result carries { pending: true }
  const resEvents = store.handleSessionEvent({ id: 'sess-t' }, {
    type: 'tool/result',
    data: {
      message: {
        toolCallId: 'call-timed-1',
        content: [{ type: 'text', text: JSON.stringify({ pending: true, callId: 'call-timed-1', message: 'waiting' }) }]
      }
    }
  });
  // Must NOT falsely emit Step Done result
  assert.equal(resEvents.some((e) => e.kind === 'workStatus' && e.payload.state === 'result'), false);
  // Waterfall endWait (non-forced) must NOT dismiss a continued question
  store.endWait(waitId);
  assert.equal(store.waitingCount, 1);
  assert.equal(store.getState(0).sections.waitingStatus.data.items[0].continued, true);

  // Even after turn/end completes, continued question must remain waiting and not emit idle
  const endEvents = store.handleSessionEvent({ id: 'sess-t' }, { type: 'turn/end', data: { reason: 'done' } });
  assert.equal(store.waitingCount, 1);
  assert.equal(endEvents.some((e) => e.kind === 'workStatus' && e.payload.state === 'idle'), false);

  // User finally submits reply -> waiting clears
  store.handleSessionEvent({ id: 'sess-t' }, {
    type: 'user/message',
    data: { source: { kind: 'user-question-reply', callId: 'call-timed-1', outcome: 'answered' } }
  });
  assert.equal(store.waitingCount, 0);
  assert.equal(store.getState(0).sections.waitingStatus.data.count, 0);
});

test('createEventStore preserves waiting session when another concurrent session finishes and prevents stale expiry', () => {
  let fakeNow = 5000;
  const store = createEventStore({
    maxEvents: 40,
    initialSeq: 40,
    sessionStaleMs: 60_000,
    now: () => fakeNow
  });

  store.handleSessionEvent({ id: 'sess-wait' }, { type: 'turn/start' });
  store.beginApprovalWait('sess-wait', { toolName: 'bash', reason: '需要批准提权' }, { fromWaterfall: true });

  // Concurrent session B runs and completes
  store.handleSessionEvent({ id: 'sess-bg' }, { type: 'turn/start' });
  store.handleSessionEvent({ id: 'sess-bg' }, { type: 'tool/call', data: { name: 'read_file' } });
  const bgEnd = store.handleSessionEvent({ id: 'sess-bg' }, { type: 'turn/end', data: { reason: 'done' } });

  assert.equal(store.waitingCount, 1);
  assert.equal(bgEnd.some((e) => e.kind === 'workStatus' && e.payload.state === 'idle'), false);

  // Advance clock past sessionStaleMs: waiting session must NOT expire while waiting for user
  fakeNow += 120_000;
  assert.equal(store.activeCount, 1);
  assert.equal(store.waitingCount, 1);
});

test('createControlServer accepts authenticated POST /api/event and blocks unauthenticated/cross-origin requests', async () => {
  const received = [];
  const server = createControlServer({
    token: 'push-secret',
    getConfig: () => ({ ...DEFAULT_CONFIG }),
    onConfigPatch: async () => ({ ...DEFAULT_CONFIG }),
    onEvent: (item) => {
      received.push(item);
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // Missing or wrong token -> 401
    const unauth = await httpReq({
      port,
      method: 'POST',
      pathname: '/api/event',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item: { kind: 'workStatus', seq: 1, payload: { state: 'working' } } })
    });
    assert.equal(unauth.status, 401);

    // Untrusted Origin -> 403
    const badOrigin = await httpReq({
      port,
      method: 'POST',
      pathname: '/api/event',
      headers: {
        'Content-Type': 'application/json',
        'X-DSH-HUD-Token': 'push-secret',
        Origin: 'https://evil.example'
      },
      body: JSON.stringify({ items: [{ kind: 'workStatus', seq: 2, payload: { state: 'working' } }] })
    });
    assert.equal(badOrigin.status, 403);

    // Single item
    const single = await httpReq({
      port,
      method: 'POST',
      pathname: '/api/event',
      headers: {
        'Content-Type': 'application/json',
        'X-DSH-HUD-Token': 'push-secret'
      },
      body: JSON.stringify({ item: { kind: 'workStatus', seq: 1, payload: { state: 'working' } } })
    });
    assert.equal(single.status, 200);
    assert.deepEqual(single.json, { ok: true, accepted: 1 });

    // Batch items
    const batch = await httpReq({
      port,
      method: 'POST',
      pathname: '/api/event',
      headers: {
        'Content-Type': 'application/json',
        'X-DSH-HUD-Token': 'push-secret'
      },
      body: JSON.stringify({
        items: [
          { kind: 'notify', seq: 2, payload: { event: { type: 'turn/start' } } },
          { kind: 'waitingStatus', seq: 3, payload: { count: 1, items: [] } }
        ]
      })
    });
    assert.equal(batch.status, 200);
    assert.deepEqual(batch.json, { ok: true, accepted: 2 });

    assert.deepEqual(
      received.map((item) => [item.kind, item.seq]),
      [
        ['workStatus', 1],
        ['notify', 2],
        ['waitingStatus', 3]
      ]
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('createEventStore suppresses phantom waiting flashes on subagent and policy=never sessions while respecting policy changes', () => {
  const emitted = [];
  const store = createEventStore({
    maxEvents: 40,
    onEmit: (item) => emitted.push(item)
  });

  // 1. Subagent with explicit header.origin = 'subagent'
  const sub1 = { id: 'sub-1', header: { origin: 'subagent' } };
  store.handleSessionEvent(sub1, { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } });
  store.handleSessionEvent(sub1, { type: 'approval/asked', data: { id: 'appr-sub-1', toolName: 'pwsh', reason: 'escalate' } });
  store.handleSessionEvent(sub1, {
    type: 'tool/call',
    data: { name: 'ask_user_question', callId: 'q-sub-1', arguments: JSON.stringify({ questions: [{ question: 'q' }] }) }
  });
  store.handleSessionEvent(sub1, { type: 'tool/call', data: { name: 'exit_plan_mode', callId: 'p-sub-1' } });
  assert.equal(store.waitingCount, 0);
  assert.equal(emitted.some((e) => e.kind === 'waitingStatus'), false);

  // 2. Delegated session where subsequent events omit session.header
  store.handleSessionEvent({ id: 'sub-2' }, { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } });
  store.handleSessionEvent({ id: 'sub-2' }, { type: 'approval/asked', data: { id: 'appr-sub-2', toolName: 'pwsh' } });
  store.handleSessionEvent({ id: 'sub-2' }, {
    type: 'tool/call',
    data: { name: 'ask_user_question', callId: 'q-sub-2', arguments: '{}' }
  });
  assert.equal(store.waitingCount, 0);
  assert.equal(emitted.some((e) => e.kind === 'waitingStatus'), false);

  // 3. Root session: suppressed while policy === 'never', active once policy switches to 'on-request'
  const root = { id: 'root-1', header: { origin: 'root' } };
  store.handleSessionEvent(root, { type: 'approval/policy', data: { policy: 'never', source: 'user' } });
  store.handleSessionEvent(root, { type: 'approval/asked', data: { id: 'appr-root-never', toolName: 'bash' } });
  assert.equal(store.waitingCount, 0);

  store.handleSessionEvent(root, { type: 'approval/policy', data: { policy: 'on-request', source: 'user' } });
  store.handleSessionEvent(root, { type: 'approval/asked', data: { id: 'appr-root-live', toolName: 'bash', reason: '需要批准' } });
  assert.equal(store.waitingCount, 1);
  assert.equal(emitted.some((e) => e.kind === 'waitingStatus' && e.payload.count === 1), true);
});

test('createEventStore summarizes subagent lifecycle (start + clean completion) without per-step spam or raw output', () => {
  const emitted = [];
  const store = createEventStore({
    maxEvents: 40,
    onEmit: (item) => emitted.push(item)
  });

  // 1. Subagent with name 'perm-watch4': only start busy + final summarized COMPLETED
  const subNamed = { id: 'sub-watch4', header: { origin: 'subagent', name: 'perm-watch4' } };
  store.handleSessionEvent(subNamed, { type: 'turn/start' });
  store.handleSessionEvent(subNamed, { type: 'tool/call', data: { name: 'pwsh', callId: 'c1' } });
  store.handleSessionEvent(subNamed, { type: 'tool/result', data: { callId: 'c1' } });
  store.handleSessionEvent(subNamed, { type: 'tool/call', data: { name: 'read_file', callId: 'c2' } });
  store.handleSessionEvent(subNamed, { type: 'tool/result', data: { callId: 'c2' } });
  store.handleSessionEvent(subNamed, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'SLEPT: yes\nESCALATION_RESULT: denied' }] } }
  });
  store.handleSessionEvent(subNamed, { type: 'turn/end', data: { reason: 'done' } });

  assert.equal(emitted.some((e) => e.kind === 'workStatus' && e.payload.state === 'working'), false);
  assert.equal(emitted.some((e) => e.kind === 'workStatus' && e.payload.state === 'result'), false);
  assert.equal(emitted[0].kind, 'workStatus');
  assert.equal(emitted[0].payload.state, 'busy');
  assert.match(emitted[0].payload.task, /perm-watch4/);

  const notifyEvt = emitted.find((e) => e.kind === 'notify');
  assert.ok(notifyEvt);
  assert.equal(notifyEvt.payload.event.data.text, '子代理 perm-watch4 已完成');
  assert.equal(notifyEvt.payload.event.data.text.includes('SLEPT'), false);

  // 2. Unnamed subagent fallback + error/aborted summaries
  const subUnnamed = { id: 'sub-unnamed', header: { origin: 'subagent' } };
  store.handleSessionEvent(subUnnamed, { type: 'turn/start' });
  const unnamedEnd = store.handleSessionEvent(subUnnamed, { type: 'turn/end', data: { reason: 'done' } });
  assert.equal(unnamedEnd.find((e) => e.kind === 'notify').payload.event.data.text, '子代理 已完成');

  const subErr = { id: 'sub-err', header: { origin: 'subagent', name: 'perm-err' } };
  store.handleSessionEvent(subErr, { type: 'turn/start' });
  const errEnd = store.handleSessionEvent(subErr, { type: 'turn/end', data: { reason: 'error' } });
  assert.equal(errEnd.find((e) => e.kind === 'notify').payload.event.data.text, '子代理 perm-err 执行出错');

  const subAbort = { id: 'sub-abort', header: { origin: 'subagent', name: 'perm-abort' } };
  store.handleSessionEvent(subAbort, { type: 'turn/start' });
  const abortEnd = store.handleSessionEvent(subAbort, { type: 'turn/end', data: { reason: 'aborted' } });
  assert.equal(abortEnd.find((e) => e.kind === 'notify').payload.event.data.text, '子代理 perm-abort 已中止');

  // 3. Root session still emits working, STEP DONE result, and real assistant text
  const root = { id: 'root-main', header: { origin: 'root' } };
  const rootStart = store.handleSessionEvent(root, { type: 'turn/start' });
  const rootCall = store.handleSessionEvent(root, { type: 'tool/call', data: { name: 'read_file', callId: 'r1' } });
  const rootResult = store.handleSessionEvent(root, { type: 'tool/result', data: { callId: 'r1' } });
  store.handleSessionEvent(root, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '根会话修复已完成' }] } }
  });
  const rootEnd = store.handleSessionEvent(root, { type: 'turn/end', data: { reason: 'done' } });

  assert.equal(rootStart[0].payload.state, 'busy');
  assert.equal(rootCall[0].payload.state, 'working');
  assert.equal(rootResult[0].payload.state, 'result');
  assert.equal(rootEnd.find((e) => e.kind === 'notify').payload.event.data.text, '根会话修复已完成');
});

test('createEventStore resolves DSH subagent names from parent subagent call/activation/preset and keeps active root workStatus', () => {
  const emitted = [];
  const store = createEventStore({
    maxEvents: 60,
    onEmit: (item) => emitted.push(item)
  });

  // 1. Root session starts, spawns subagent 'perm-watch5' via tool/call + activation result
  const root = { id: 'root-5', header: { origin: 'root' } };
  const child = {
    id: 'child-5',
    header: { origin: 'subagent', parentSession: 'root-5', agentPreset: 'explore' }
  };

  store.handleSessionEvent(root, { type: 'turn/start' });
  store.handleSessionEvent(root, {
    type: 'tool/call',
    data: { name: 'subagent', callId: 'call-sub-5', arguments: JSON.stringify({ name: 'perm-watch5' }) }
  });
  const subToolResult = store.handleSessionEvent(root, {
    type: 'tool/result',
    data: {
      callId: 'call-sub-5',
      message: {
        toolCallId: 'call-sub-5',
        content: [{ type: 'text', text: JSON.stringify({ kind: 'activation', name: 'perm-watch5' }) }]
      }
    }
  });
  assert.equal(
    subToolResult.some((e) => e.kind === 'workStatus' && e.payload.state === 'result'),
    false
  );

  const beforeChildCount = emitted.length;
  store.handleSessionEvent(child, { type: 'turn/start' });
  store.handleSessionEvent(child, { type: 'tool/call', data: { name: 'pwsh', callId: 'c5-1' } });
  store.handleSessionEvent(child, { type: 'tool/result', data: { callId: 'c5-1' } });
  store.handleSessionEvent(child, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'SLEPT: yes\nESCALATION_RESULT: denied' }] } }
  });
  const childEnd = store.handleSessionEvent(child, { type: 'turn/end', data: { reason: 'done' } });

  // Subagent never clobbered active root's workStatus
  const childWorkEvents = emitted.slice(beforeChildCount).filter((e) => e.kind === 'workStatus');
  assert.equal(childWorkEvents.length, 0);
  assert.equal(store.getState(0).sections.workStatus.data.sessionId, 'root-5');
  assert.equal(childEnd.find((e) => e.kind === 'notify').payload.event.data.text, '子代理 perm-watch5 已完成');

  // 2. Activation result arriving after child turn/start (parent tool/call had no name) still names child
  const childLate = {
    id: 'child-late',
    header: { origin: 'subagent', parentSession: 'root-5', agentPreset: 'explore' }
  };
  store.handleSessionEvent(childLate, { type: 'turn/start' });
  store.handleSessionEvent(root, {
    type: 'tool/result',
    data: {
      callId: 'call-sub-late',
      message: {
        toolCallId: 'call-sub-late',
        content: [{ type: 'text', text: JSON.stringify({ kind: 'activation', name: 'perm-late' }) }]
      }
    }
  });
  const lateEnd = store.handleSessionEvent(childLate, { type: 'turn/end', data: { reason: 'done' } });
  assert.equal(lateEnd.find((e) => e.kind === 'notify').payload.event.data.text, '子代理 perm-late 已完成');

  // 3. Fallback to header.agentPreset when neither parent call nor activation provides a name
  const childPreset = {
    id: 'child-preset',
    header: { origin: 'subagent', parentSession: 'root-6', agentPreset: 'reviewer' }
  };
  store.handleSessionEvent(childPreset, { type: 'turn/start' });
  const presetEnd = store.handleSessionEvent(childPreset, { type: 'turn/end', data: { reason: 'done' } });
  assert.equal(presetEnd.find((e) => e.kind === 'notify').payload.event.data.text, '子代理 reviewer 已完成');
});

test('createSeqDeduper drops same-epoch duplicates but accepts new eventStore epoch even with lower seq', () => {
  const deduper = createSeqDeduper();

  assert.equal(deduper.accept({ epoch: 'ep-1', seq: 1000 }), true);
  assert.equal(deduper.accept({ epoch: 'ep-1', seq: 1000 }), false);
  assert.equal(deduper.accept({ epoch: 'ep-1', seq: 999 }), false);
  assert.equal(deduper.accept({ epoch: 'ep-1', seq: 1001 }), true);

  // Plugin reload / NTP clock rollback starts a new epoch with lower seq -> must be accepted!
  assert.equal(deduper.accept({ epoch: 'ep-2', seq: 500 }), true);
  assert.equal(deduper.accept({ epoch: 'ep-2', seq: 500 }), false);
  assert.equal(deduper.accept({ epoch: 'ep-2', seq: 501 }), true);

  // Legacy items without epoch continue monotonic seq dedup
  assert.equal(deduper.accept({ seq: 501 }), false);
  assert.equal(deduper.accept({ seq: 502 }), true);
  assert.equal(deduper.accept({ kind: 'testBubble' }), true);
});

test('createEventStore attaches epoch, truncates oversized assistant text, and handles null primary display in computeWindowBounds', () => {
  const store = createEventStore({ maxEvents: 10, initialSeq: 50, epoch: 'test-epoch' });
  const root = { id: 'root-big', header: { origin: 'root' } };
  store.handleSessionEvent(root, { type: 'turn/start' });
  store.handleSessionEvent(root, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'A'.repeat(2000) }] } }
  });
  const ended = store.handleSessionEvent(root, { type: 'turn/end', data: { reason: 'done' } });
  const notify = ended.find((e) => e.kind === 'notify');
  assert.equal(notify.epoch, 'test-epoch');
  assert.equal(notify.payload.event.data.text.length, 600);

  // computeWindowBounds must not throw when screen.getPrimaryDisplay() transiently returns null/undefined
  const emptyScreen = { getPrimaryDisplay: () => null, getAllDisplays: () => [] };
  const bounds = computeWindowBounds({ screenPosition: 'right' }, emptyScreen);
  assert.equal(bounds.width, 380);
  assert.equal(bounds.height, 680);
  assert.equal(Number.isFinite(bounds.x), true);
  assert.equal(Number.isFinite(bounds.y), true);
});

test('createWindowSurfaceGuard restores hidden/minimized/demoted windows and recreates crashed renderers with budget cap', () => {
  let fakeNow = 10_000;
  let visible = false;
  let minimized = true;
  let alwaysOnTop = false;
  let destroyed = false;
  let crashed = false;
  const ops = [];
  const recreateReasons = [];

  const mockWin = {
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    restore: () => {
      minimized = false;
      ops.push('restore');
    },
    isVisible: () => visible,
    showInactive: () => {
      visible = true;
      ops.push('showInactive');
    },
    isAlwaysOnTop: () => alwaysOnTop,
    setAlwaysOnTop: (flag, level) => {
      alwaysOnTop = flag;
      ops.push(`setAlwaysOnTop:${flag}:${level || ''}`);
    },
    setVisibleOnAllWorkspaces: () => {},
    moveTop: () => ops.push('moveTop'),
    webContents: {
      isDestroyed: () => destroyed,
      isCrashed: () => crashed
    }
  };

  const guard = createWindowSurfaceGuard({
    getWindow: () => mockWin,
    applyIgnoreMouseEvents: () => ops.push('applyIgnoreMouse'),
    updateWindowPosition: () => ops.push('reposition'),
    onNeedsRecreate: (reason) => recreateReasons.push(reason),
    reassertIntervalMs: 15_000,
    recoveryWindowMs: 60_000,
    maxRecoveriesInWindow: 2,
    now: () => fakeNow
  });

  // 1. Minimized + hidden + lost alwaysOnTop -> restores, shows inactive, toggles topmost, re-applies click-through
  assert.equal(guard.ensureVisibleAndOnTop(), true);
  assert.equal(minimized, false);
  assert.equal(visible, true);
  assert.equal(alwaysOnTop, true);
  assert.deepEqual(ops, [
    'restore',
    'showInactive',
    'setAlwaysOnTop:false:',
    'setAlwaysOnTop:true:screen-saver',
    'moveTop',
    'applyIgnoreMouse'
  ]);

  // 2. Rapid subsequent event within interval does NOT spam setAlwaysOnTop
  ops.length = 0;
  fakeNow += 2_000;
  assert.equal(guard.ensureVisibleAndOnTop(), true);
  assert.deepEqual(ops, []);

  // 3. Force reassert + reposition (e.g. after Windows sleep/unlock) toggles topmost & repositions
  assert.equal(guard.ensureVisibleAndOnTop({ forceReassert: true, reposition: true }), true);
  assert.deepEqual(ops, [
    'reposition',
    'setAlwaysOnTop:false:',
    'setAlwaysOnTop:true:screen-saver',
    'moveTop',
    'applyIgnoreMouse'
  ]);

  // 4. Crashed renderer triggers recreate up to budget cap, then pauses until window expires
  crashed = true;
  assert.equal(guard.ensureVisibleAndOnTop(), false);
  assert.equal(guard.ensureVisibleAndOnTop(), false);
  assert.equal(guard.ensureVisibleAndOnTop(), false);
  assert.equal(recreateReasons.length, 2);

  fakeNow += 61_000;
  assert.equal(guard.ensureVisibleAndOnTop(), false);
  assert.equal(recreateReasons.length, 3);
});

test('createControlServer exposes authenticated GET /api/health', async () => {
  const token = 'health-secret';
  const server = createControlServer({
    token,
    getConfig: () => ({ ...DEFAULT_CONFIG }),
    onConfigPatch: async () => ({ ...DEFAULT_CONFIG }),
    getHealth: () => ({ ok: true, windowAlive: true, rendererReady: true, visible: true, alwaysOnTop: true })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const unauth = await httpReq({ port, method: 'GET', pathname: '/api/health' });
    assert.equal(unauth.status, 401);

    const ok = await httpReq({
      port,
      method: 'GET',
      pathname: '/api/health',
      headers: { 'X-DSH-HUD-Token': token }
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    assert.equal(ok.json.windowAlive, true);
    assert.equal(ok.json.alwaysOnTop, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('createEventStore handles DSH 0.3.0 object turn/end reasons and subagent activation meta/text', () => {
  const store = createEventStore({ maxEvents: 60 });

  // 1. DSH 0.3.0 subagent tool/result puts { kind: 'activation', name } in data.meta and text 'started subagent <name>'
  const root = { id: 'root-030', header: {} };
  const child = { id: 'child-030', header: { origin: 'subagent', parentSession: 'root-030' } };

  store.handleSessionEvent(root, { type: 'turn/start', data: { turn: 1 } });
  const subRes = store.handleSessionEvent(root, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      meta: { kind: 'activation', name: 'inspector-030' },
      message: {
        role: 'tool',
        toolCallId: 'call-sub-030',
        content: [{ type: 'text', text: 'started subagent inspector-030' }]
      }
    }
  });
  assert.equal(subRes.some((e) => e.kind === 'workStatus' && e.payload.state === 'result'), false);

  store.handleSessionEvent(child, { type: 'turn/start', data: { turn: 1 } });
  const abortEnd = store.handleSessionEvent(child, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }
  });
  assert.equal(abortEnd.find((e) => e.kind === 'notify').payload.event.data.text, '子代理 inspector-030 已中止');

  const childErr = { id: 'child-030-err', header: { origin: 'subagent', name: 'worker-err' } };
  store.handleSessionEvent(childErr, { type: 'turn/start', data: { turn: 1 } });
  const errEnd = store.handleSessionEvent(childErr, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } }
  });
  assert.equal(errEnd.find((e) => e.kind === 'notify').payload.event.data.text, '子代理 worker-err 执行出错');

  // 2. Text-only fallback ("started subagent <name>") without meta
  const childText = { id: 'child-030-text', header: { origin: 'subagent', parentSession: 'root-030' } };
  store.handleSessionEvent(root, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 2,
      message: {
        role: 'tool',
        toolCallId: 'call-sub-text',
        content: [{ type: 'text', text: 'started subagent text-agent' }]
      }
    }
  });
  store.handleSessionEvent(childText, { type: 'turn/start', data: { turn: 1 } });
  const blockedEnd = store.handleSessionEvent(childText, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'blocked' } }
  });
  assert.equal(blockedEnd.find((e) => e.kind === 'notify').payload.event.data.text, '子代理 text-agent 已拒绝');

  // 3. Continued timed user-question clears when turn/end has object reason { kind: 'aborted' } or { kind: 'error' }
  const waitId = store.beginUserQuestionWait(
    'root-030',
    { questions: [{ id: 'q1', question: 'Pick one' }], wait: { callId: 'call-q-030', timed: true } },
    { fromWaterfall: true }
  );
  store.markWaitContinued(waitId);
  assert.equal(store.waitingCount, 1);

  store.handleSessionEvent(root, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }
  });
  assert.equal(store.waitingCount, 0);
});
