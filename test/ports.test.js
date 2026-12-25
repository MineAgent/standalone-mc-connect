import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Application } from '../src/app.js';
import { EventHub } from '../src/events/hub.js';
import { SessionLog } from '../src/sessions/log.js';
import { buildToolDefinitions } from '../src/tools/definitions.js';
import { ToolRuntime } from '../src/tools/runtime.js';
import { McClients } from '../src/mc/http.js';

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('等待条件超时');
}

function testLogger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function appConfig(root, eventPort) {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: root,
    sessionsDir: join(root, 'sessions'),
    settingsPath: join(root, 'settings.json'),
    mcBaseUrl: 'http://127.0.0.1:3420',
    eventHost: '127.0.0.1',
    eventPort,
    batchWindowMs: 20,
    luaCommand: 'lua',
    sessionEventCatalogUrl: 'http://127.0.0.1:3420/evt/',
  };
}

function api(app) {
  return async (path, options = {}) => {
    const response = await fetch(`${app.url}${path}`, {
      ...options,
      headers: {
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.headers ?? {}),
      },
    });
    return { status: response.status, data: await response.json() };
  };
}

async function addModel(json) {
  const created = await json('/api/models', {
    method: 'POST',
    body: JSON.stringify({
      name: '测试模型',
      baseUrl: 'http://127.0.0.1:4101/v1',
      model: 'provider',
      apiKey: 'key',
    }),
  });
  assert.equal(created.status, 200);
  return created.data.model.id;
}

test('会话端口：默认值、唯一性、释放与重新设置，并持久化到追加日志', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mineagent-mc-ports-test-'));
  const defaultEventPort = await freePort();
  const config = appConfig(root, defaultEventPort);
  const llmCall = async ({ onText }) => {
    const answer = '收到';
    onText(answer);
    return { content: answer, reasoning: '', toolCalls: [] };
  };
  let app = new Application({ config, llmCall, logger: testLogger() });
  await app.start();
  try {
    let json = api(app);
    const status = await json('/api/status');
    assert.deepEqual(status.data.defaultPorts, { mcPort: 3420, eventPort: defaultEventPort });
    const modelId = await addModel(json);

    // 省略端口时沿用环境默认值。
    const a = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId }),
    });
    assert.equal(a.status, 200);
    assert.equal(a.data.session.mcPort, 3420);
    assert.equal(a.data.session.eventPort, defaultEventPort);
    assert.equal(a.data.session.portReady, true);

    // 默认事件端口已经被 A 占用。
    const conflictDefault = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId }),
    });
    assert.equal(conflictDefault.status, 409);
    assert.match(conflictDefault.data.error, new RegExp(String(defaultEventPort)));

    // 范围与类型校验。
    for (const body of [
      { modelId, mcPort: 0 },
      { modelId, mcPort: 70000 },
      { modelId, mcPort: '3420' },
      { modelId, eventPort: 0 },
      { modelId, eventPort: 65536 },
      { modelId, eventPort: 3.5 },
    ]) {
      const invalid = await json('/api/sessions', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      assert.equal(invalid.status, 400, JSON.stringify(body));
    }

    const bEventPort = await freePort();
    const b = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId, mcPort: 4012, eventPort: bEventPort }),
    });
    assert.equal(b.status, 200);
    assert.equal(b.data.session.mcPort, 4012);
    assert.equal(b.data.session.eventPort, bEventPort);
    assert.equal(b.data.session.portReady, true);

    // 释放 A 的默认端口后，A 在设置端口前不能发送消息。
    const released = await json(`/api/sessions/${a.data.session.id}/event-port`, { method: 'DELETE' });
    assert.equal(released.status, 200);
    assert.equal(released.data.session.eventPort, null);
    assert.equal(released.data.session.portReady, false);
    const blocked = await json(`/api/sessions/${a.data.session.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '继续' }),
    });
    assert.equal(blocked.status, 409);
    assert.match(blocked.data.error, /event receiving port/);

    // 释放的端口可立即分配给新会话。
    const c = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId, eventPort: defaultEventPort }),
    });
    assert.equal(c.status, 200);
    assert.equal(c.data.session.eventPort, defaultEventPort);
    const conflictC = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId, eventPort: defaultEventPort }),
    });
    assert.equal(conflictC.status, 409);

    // 不能占用其他会话的端口，也不能设置非法端口。
    const conflictSet = await json(`/api/sessions/${a.data.session.id}/event-port`, {
      method: 'PUT',
      body: JSON.stringify({ eventPort: bEventPort }),
    });
    assert.equal(conflictSet.status, 409);
    const invalidSet = await json(`/api/sessions/${a.data.session.id}/event-port`, {
      method: 'PUT',
      body: JSON.stringify({ eventPort: 0 }),
    });
    assert.equal(invalidSet.status, 400);

    const newPort = await freePort();
    const set = await json(`/api/sessions/${a.data.session.id}/event-port`, {
      method: 'PUT',
      body: JSON.stringify({ eventPort: newPort }),
    });
    assert.equal(set.status, 200);
    assert.equal(set.data.session.eventPort, newPort);
    assert.equal(set.data.session.portReady, true);
    const sent = await json(`/api/sessions/${a.data.session.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '你好' }),
    });
    assert.equal(sent.status, 200);
    await waitFor(async () => {
      const snapshot = await json(`/api/sessions/${a.data.session.id}`);
      return snapshot.data.session.entries.some(
        (entry) => entry.type === 'assistant_message' && entry.content[0]?.text === '收到',
      );
    });

    // 原会话头不被改写，端口变化以追加记录保存。
    const logPath = join(config.sessionsDir, a.data.session.id, 'session.jsonl');
    const records = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(records[0].type, 'session');
    assert.equal(records[0].eventPort, defaultEventPort);
    assert.equal(records[0].mcPort, 3420);
    assert.deepEqual(
      records.filter((entry) => entry.type === 'session_event_port').map((entry) => entry.eventPort),
      [null, newPort],
    );

    // 重启后端口占用状态与自定义 MC 端口都从日志恢复。
    await app.stop();
    app = new Application({ config, llmCall, logger: testLogger() });
    await app.start();
    json = api(app);
    const restoredA = await json(`/api/sessions/${a.data.session.id}`);
    assert.equal(restoredA.data.session.eventPort, newPort);
    assert.equal(restoredA.data.session.portReady, true);
    const restoredB = await json(`/api/sessions/${b.data.session.id}`);
    assert.equal(restoredB.data.session.mcPort, 4012);
    assert.equal(restoredB.data.session.eventPort, bEventPort);
    const restoredC = await json(`/api/sessions/${c.data.session.id}`);
    assert.equal(restoredC.data.session.eventPort, defaultEventPort);
    const conflictAfterRestart = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId, eventPort: newPort }),
    });
    assert.equal(conflictAfterRestart.status, 409);
  } finally {
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('直接换端口：保存失败保留原归属，成功后旧端口可复用，释放期间拒绝并发操作', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mineagent-mc-port-change-'));
  const app = new Application({ config: appConfig(root, 3422), logger: testLogger() });
  await app.start();
  try {
    const json = api(app);
    const modelId = await addModel(json);
    const session = app.sessions.create({ modelId });
    const { id } = session;
    const change = () => json(`/api/sessions/${id}/event-port`, {
      method: 'PUT', body: JSON.stringify({ eventPort: 3423 }),
    });
    const save = session.log.setEventPort;
    session.log.setEventPort = () => { throw new Error('模拟写入失败'); };
    await assert.rejects(app.sessions.setEventPort(id, 3423), /模拟写入失败/);
    session.log.setEventPort = save;
    assert.equal(session.eventPort, 3422);
    assert.throws(() => app.sessions.create({ modelId }), { status: 409 });
    assert.equal(app.sessions.eventPortOwners.has(3423), false);

    const changed = await change();
    assert.equal(changed.status, 200);
    assert.equal(changed.data.session.eventPort, 3423);
    assert.equal(app.sessions.create({ modelId }).eventPort, 3422);
    assert.throws(() => app.sessions.create({ modelId, eventPort: 3423 }), { status: 409 });

    const stop = app.eventHub.stopSession;
    let finish;
    app.eventHub.stopSession = () => new Promise((resolve) => { finish = resolve; });
    const releasing = app.sessions.releaseEventPort(id);
    try {
      await assert.rejects(app.sessions.setEventPort(id, 3424), { status: 409 });
      await assert.rejects(app.sessions.releaseEventPort(id), { status: 409 });
      assert.throws(() => session.sendUserMessage('并发消息'), { status: 409 });
      assert.throws(() => session.startJob('test', async () => {}), { status: 409 });
    } finally {
      app.eventHub.stopSession = stop;
      finish(false);
      await releasing;
    }
    assert.equal(session.eventPort, null);
    assert.equal((await change()).status, 200);
  } finally {
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('会话运行期间拒绝设置或释放事件端口，停止后可释放', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mineagent-mc-ports-active-'));
  const port = await freePort();
  const config = appConfig(root, await freePort());
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started = 0;
  const llmCall = async () => {
    started += 1;
    await gate;
    return { content: '完成', reasoning: '', toolCalls: [] };
  };
  const app = new Application({ config, llmCall, logger: testLogger() });
  await app.start();
  try {
    const json = api(app);
    const modelId = await addModel(json);
    const created = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId, eventPort: port }),
    });
    assert.equal(created.status, 200);
    const id = created.data.session.id;
    const sent = await json(`/api/sessions/${id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '开始' }),
    });
    assert.equal(sent.status, 200);
    await waitFor(() => started === 1);

    const otherPort = await freePort();
    const setWhileRunning = await json(`/api/sessions/${id}/event-port`, {
      method: 'PUT',
      body: JSON.stringify({ eventPort: otherPort }),
    });
    assert.equal(setWhileRunning.status, 409);
    const releaseWhileRunning = await json(`/api/sessions/${id}/event-port`, { method: 'DELETE' });
    assert.equal(releaseWhileRunning.status, 409);

    release();
    await waitFor(async () => {
      const snapshot = await json(`/api/sessions/${id}`);
      return snapshot.data.session.running === false;
    });
    const released = await json(`/api/sessions/${id}/event-port`, { method: 'DELETE' });
    assert.equal(released.status, 200);
    assert.equal(released.data.session.eventPort, null);
  } finally {
    release();
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('旧会话没有端口字段时视为未设置事件端口，必须先设置才能继续', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mineagent-mc-ports-legacy-'));
  const sessionsDir = join(root, 'sessions');
  const legacy = SessionLog.create(sessionsDir, {
    systemPrompt: '旧会话',
    tools: buildToolDefinitions(),
    imagePolicy: false,
  });
  const config = appConfig(root, await freePort());
  const app = new Application({
    config,
    llmCall: async ({ onText }) => {
      onText('继续成功');
      return { content: '继续成功', reasoning: '', toolCalls: [] };
    },
    logger: testLogger(),
  });
  await app.start();
  try {
    const json = api(app);
    const snapshot = await json(`/api/sessions/${legacy.id}`);
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.data.session.eventPort, null);
    assert.equal(snapshot.data.session.portReady, false);
    assert.equal(snapshot.data.session.mcPort, 3420);
    const blocked = await json(`/api/sessions/${legacy.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '继续' }),
    });
    assert.equal(blocked.status, 409);

    const port = await freePort();
    const set = await json(`/api/sessions/${legacy.id}/event-port`, {
      method: 'PUT',
      body: JSON.stringify({ eventPort: port }),
    });
    assert.equal(set.status, 200);
    assert.equal(set.data.session.eventPort, port);
    assert.equal(set.data.session.portReady, true);
  } finally {
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('重复事件端口加载时只保留先加载会话，冲突会话视为未设置', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mineagent-mc-ports-dup-'));
  const sessionsDir = join(root, 'sessions');
  const port = await freePort();
  const first = SessionLog.create(sessionsDir, {
    systemPrompt: '一',
    tools: buildToolDefinitions(),
    eventPort: port,
  });
  const second = SessionLog.create(sessionsDir, {
    systemPrompt: '二',
    tools: buildToolDefinitions(),
    eventPort: port,
  });
  const config = appConfig(root, await freePort());
  const warnings = [];
  const app = new Application({
    config,
    logger: { ...testLogger(), warn(message) { warnings.push(message); } },
  });
  await app.start();
  try {
    const json = api(app);
    const list = await json('/api/sessions');
    assert.equal(list.status, 200);
    const byId = new Map(list.data.sessions.map((session) => [session.id, session]));
    const owners = [byId.get(first.id), byId.get(second.id)].filter((session) => session.eventPort === port);
    const losers = [byId.get(first.id), byId.get(second.id)].filter((session) => session.eventPort === null);
    assert.equal(owners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(losers[0].portReady, false);
    assert.equal(warnings.some((message) => message.includes(String(port))), true);
  } finally {
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

function hubSession(id, eventPort, injected) {
  let subscription;
  return {
    id,
    eventPort,
    setSubscription(value) { subscription = value; },
    clearSubscription() { subscription = undefined; },
    getSubscription() { return subscription; },
    injectContext(source, content) { injected.push({ source, content }); },
    appendLog() {},
  };
}

test('事件总线按会话的事件端口分别监听与分发，停止一个订阅不影响其他端口', async () => {
  const defaultPort = await freePort();
  const portA = await freePort();
  const portB = await freePort();
  const hub = new EventHub({
    host: '127.0.0.1',
    port: defaultPort,
    batchWindowMs: 20,
    baseUrl: 'http://127.0.0.1:1',
    luaCommand: 'lua',
    settings: { value: { eventDeliveryEnabled: true } },
    logger: testLogger(),
  });
  const injectedA = [];
  const injectedB = [];
  const sessionA = hubSession('sa', portA, injectedA);
  const sessionB = hubSession('sb', portB, injectedB);
  try {
    await hub.start(sessionA, {
      mode: 'common',
      eventTypes: ['chat'],
      durationSeconds: 0,
      maxEvents: 0,
    });
    await hub.start(sessionB, {
      mode: 'common',
      eventTypes: ['chat'],
      durationSeconds: 0,
      maxEvents: 0,
    });
    assert.equal(hub.listening, true);
    assert.deepEqual(
      hub.listenerStatus().listeners.map((item) => item.port).sort((a, b) => a - b),
      [portA, portB].sort((a, b) => a - b),
    );
    const post = (port, message) => fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'chat', data: { message } }),
    });
    assert.equal((await post(portA, '只给 A')).status, 200);
    await waitFor(() => injectedA.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(injectedB.length, 0);
    assert.match(injectedA[0].content[0].text, /只给 A/);

    assert.equal((await post(portB, '只给 B')).status, 200);
    await waitFor(() => injectedB.length === 1);
    assert.equal(injectedA.length, 1);
    assert.match(injectedB[0].content[0].text, /只给 B/);

    // 没有事件端口的会话不能开始订阅。
    await assert.rejects(
      hub.start(hubSession('sn', null, []), {
        mode: 'common',
        eventTypes: null,
        durationSeconds: 0,
        maxEvents: 0,
      }),
      /event receiving port/,
    );

    await hub.stopSession('sa', '结束', false);
    await waitFor(() => !hub.listenerStatus().listeners.some((item) => item.port === portA));
    assert.equal(hub.listenerStatus().listeners.some((item) => item.port === portB), true);
    assert.equal(hub.status('sb').status, 'active');
  } finally {
    await hub.dispose();
  }
});

async function fakeMcServer(marker) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url === '/aif/info') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: { server: marker } }));
      return;
    }
    if (request.url === '/evt/') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(`${marker} 事件\n`);
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function toolSession(id, mcBaseUrl) {
  const jobs = new Map();
  return {
    id,
    mcBaseUrl,
    jobs,
    log: { saveImage() { return {}; } },
    startJob(name, runner) {
      const jobId = `job-${jobs.size + 1}`;
      const controller = new AbortController();
      const promise = runner(controller.signal, jobId);
      const job = { id: jobId, name, promise, controller };
      jobs.set(jobId, job);
      return job;
    },
    appendLog() {},
    injectContext() {},
  };
}

test('工具运行时按会话的 MC 端口选择 HTTP 服务与事件目录', async () => {
  const serverA = await fakeMcServer('服务器A');
  const serverB = await fakeMcServer('服务器B');
  try {
    const runtime = new ToolRuntime({
      clients: new McClients(serverA.url),
      baseUrl: serverA.url,
      luaCommand: 'lua',
      eventHub: {
        async start() { return { status: 'subscribed' }; },
        async stopSession() { return false; },
        status() { return { status: 'inactive' }; },
      },
      settings: { value: {} },
    });
    const sessionA = toolSession('ta', serverA.url);
    const sessionB = toolSession('tb', serverB.url);

    // 同步便利工具必须直接访问所属会话的服务，不能串到默认端口。
    const [playerA, playerB] = await Promise.all([sessionA, sessionB].map((session) =>
      runtime.execute('mc_player', {}, {
        session, callId: `player-${session.id}`, signal: new AbortController().signal,
      })));
    assert.match(playerA.content[0].text, /服务器A/);
    assert.match(playerB.content[0].text, /服务器B/);
    assert.deepEqual(serverA.requests, ['/aif/info']);
    assert.deepEqual(serverB.requests, ['/aif/info']);

    const reqA = await runtime.execute('mc_request', { endpoint: '/aif/info' }, {
      session: sessionA,
      callId: 'c-a',
      signal: new AbortController().signal,
    });
    const doneA = await sessionA.jobs.get(reqA.meta.jobId).promise;
    assert.match(doneA.content[0].text, /服务器A/);

    const reqB = await runtime.execute('mc_request', { endpoint: '/aif/info' }, {
      session: sessionB,
      callId: 'c-b',
      signal: new AbortController().signal,
    });
    const doneB = await sessionB.jobs.get(reqB.meta.jobId).promise;
    assert.match(doneB.content[0].text, /服务器B/);
    assert.deepEqual(serverA.requests, ['/aif/info', '/aif/info']);
    assert.deepEqual(serverB.requests, ['/aif/info', '/aif/info']);

    const typesA = await runtime.execute('get_mc_event_types', {}, {
      session: sessionA,
      callId: 't-a',
      signal: new AbortController().signal,
    });
    assert.match(typesA.content[0].text, /服务器A/);
    const typesB = await runtime.execute('get_mc_event_types', {}, {
      session: sessionB,
      callId: 't-b',
      signal: new AbortController().signal,
    });
    assert.match(typesB.content[0].text, /服务器B/);
  } finally {
    await serverA.close();
    await serverB.close();
  }
});
