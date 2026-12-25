import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Application } from '../src/app.js';

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('等待条件超时');
}

function parseSseFrame(frame, push) {
  const dataLines = frame.split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart());
  if (dataLines.length === 0) return;
  try {
    push(JSON.parse(dataLines.join('\n')));
  } catch {
    // 测试只关心 JSON 事件。
  }
}

async function openEvents(url) {
  const controller = new AbortController();
  const events = [];
  const response = await fetch(url, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const readPromise = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let index = buffer.indexOf('\n\n');
        while (index !== -1) {
          parseSseFrame(buffer.slice(0, index), (event) => events.push(event));
          buffer = buffer.slice(index + 2);
          index = buffer.indexOf('\n\n');
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
  })();
  return {
    events,
    close() {
      controller.abort();
      return readPromise.catch(() => {});
    },
  };
}

test('3423 API：设置不回传 Key，会话不删除，聊天与提问走同一套接口', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mineagent-mc-api-test-'));
  const mcServer = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok');
  });
  await new Promise((resolve) => mcServer.listen(0, '127.0.0.1', resolve));
  const mcUrl = `http://127.0.0.1:${mcServer.address().port}`;
  const eventPort = await freePort();

  /** @type {{content: string, toolCalls?: object[]}[]} */
  const script = [];
  const llmCall = async ({ onText }) => {
    const next = script.shift() ?? { content: '默认回复' };
    if (next.content.length > 0) onText(next.content);
    return {
      content: next.content,
      reasoning: '',
      toolCalls: next.toolCalls ?? [],
    };
  };
  const app = new Application({
    config: {
      host: '127.0.0.1',
      port: 0,
      dataDir: root,
      sessionsDir: join(root, 'sessions'),
      settingsPath: join(root, 'settings.json'),
      mcBaseUrl: mcUrl,
      eventHost: '127.0.0.1',
      eventPort,
      batchWindowMs: 20,
      luaCommand: 'lua',
      sessionEventCatalogUrl: `${mcUrl}/evt/`,
    },
    llmCall,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  await app.start();
  const base = app.url;
  const json = async (path, options = {}) => {
    const response = await fetch(`${base}${path}`, {
      ...options,
      headers: {
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.headers ?? {}),
      },
    });
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { response, data, text };
  };
  try {
    // 初始有一个未填 Key 的默认模型；开始会话必须明确选择完整可用的模型。
    const initialSettings = await json('/api/settings');
    assert.equal(initialSettings.data.settings.models.length, 1);
    assert.equal(initialSettings.data.settings.models[0].hasApiKey, false);
    assert.equal(initialSettings.data.settings.models[0].ready, false);
    assert.equal(initialSettings.data.settings.defaultPrompt.name, '默认 prompt');
    assert.match(initialSettings.data.settings.defaultPrompt.content, /You are controlling the local Minecraft/);
    assert.equal((await json('/api/status')).data.modelConfigured, false);
    const noModel = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(noModel.response.status, 400);
    assert.match(noModel.data.error, /选择.*模型/);

    // 设置里添加多个模型：每个模型有自己的地址、模型名、Key 和图片能力。
    const added = await json('/api/models', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Fake A',
        baseUrl: 'http://127.0.0.1:1/v1',
        model: 'fake-model',
        apiKey: 'super-secret-key',
        supportsImages: false,
        reasoningEffort: 'high',
      }),
    });
    assert.equal(added.response.status, 200);
    assert.equal(added.data.model.name, 'Fake A');
    assert.equal(added.data.model.hasApiKey, true);
    assert.equal(added.data.model.ready, true);
    assert.equal(added.data.model.reasoningEffort, 'high');
    assert.equal(added.text.includes('super-secret-key'), false);
    const modelId = added.data.model.id;
    const unready = await json('/api/models', {
      method: 'POST',
      body: JSON.stringify({ name: '还没有 Key', baseUrl: 'https://api.example.com/v1', model: 'future' }),
    });
    assert.equal(unready.data.model.ready, false);
    const unreadySession = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId: unready.data.model.id }),
    });
    assert.equal(unreadySession.response.status, 400);
    assert.match(unreadySession.data.error, /还未配置完整/);
    const loaded = await json('/api/settings');
    assert.equal(loaded.text.includes('super-secret-key'), false);
    assert.equal(loaded.data.settings.models.length, 3);
    assert.equal(loaded.data.settings.models.some((model) => model.id === modelId && model.name === 'Fake A'), true);
    assert.equal((await json('/api/status')).data.modelConfigured, true);
    const invalidModel = await json('/api/models', {
      method: 'POST',
      body: JSON.stringify({ name: '坏地址', baseUrl: 'not a url', model: 'm' }),
    });
    assert.equal(invalidModel.response.status, 400);
    assert.match(invalidModel.data.error, /接口地址/);
    const failedTest = await json(`/api/models/${modelId}/test`, { method: 'POST' });
    assert.equal(failedTest.response.status, 502);
    assert.match(failedTest.data.error, /连接模型接口失败/);
    const eventOff = await json('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ eventDeliveryEnabled: false }),
    });
    assert.equal(eventOff.response.status, 200);
    assert.equal(eventOff.data.settings.eventDeliveryEnabled, false);
    const eventOn = await json('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ eventDeliveryEnabled: true }),
    });
    assert.equal(eventOn.data.settings.eventDeliveryEnabled, true);

    const created = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId }),
    });
    assert.equal(created.response.status, 200);
    assert.match(created.data.session.systemPrompt, /Minecraft/);
    assert.equal(created.data.session.model.id, modelId);
    assert.equal(created.data.session.model.name, 'Fake A');
    const sessionId = created.data.session.id;
    assert.equal(created.data.session.approval, null);

    // 每次工具调用都必须经页面批准；拒绝不会执行工具。
    script.push({
      content: '',
      toolCalls: [{ id: 'approve-call-1', name: 'get_mc_event_types', arguments: '{}' }],
    });
    script.push({ content: '已批准并继续' });
    await json(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '批准测试' }),
    });
    await waitFor(async () => {
      const current = await json(`/api/sessions/${sessionId}`);
      return current.data.session.approval?.callId === 'approve-call-1';
    });
    const awaiting = (await json(`/api/sessions/${sessionId}`)).data.session;
    assert.equal(awaiting.status, 'waiting_user');
    assert.equal(awaiting.approval.name, 'get_mc_event_types');
    assert.deepEqual(awaiting.approval.arguments, {});
    assert.equal(awaiting.entries.some((entry) => entry.type === 'tool_result'), false);
    const wrongApproval = await json(`/api/sessions/${sessionId}/approvals/wrong-call/approve`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(wrongApproval.response.status, 409);
    const approved = await json(`/api/sessions/${sessionId}/approvals/approve-call-1/approve`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(approved.response.status, 200);
    await waitFor(async () => {
      const current = await json(`/api/sessions/${sessionId}`);
      return current.data.session.entries.some(
        (entry) => entry.type === 'assistant_message' && entry.content[0]?.text === '已批准并继续',
      );
    });
    const approvedResult = (await json(`/api/sessions/${sessionId}`)).data.session.entries
      .find((entry) => entry.type === 'tool_result' && entry.callId === 'approve-call-1');
    assert.equal(approvedResult.status, 'ok');

    script.push({
      content: '',
      toolCalls: [{ id: 'reject-call-1', name: 'mc_stop_lua', arguments: '{"id":"none"}' }],
    });
    script.push({ content: '已收到拒绝' });
    await json(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '拒绝测试' }),
    });
    await waitFor(async () => {
      const current = await json(`/api/sessions/${sessionId}`);
      return current.data.session.approval?.callId === 'reject-call-1';
    });
    const rejected = await json(`/api/sessions/${sessionId}/approvals/reject-call-1/reject`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(rejected.response.status, 200);
    await waitFor(async () => {
      const current = await json(`/api/sessions/${sessionId}`);
      return current.data.session.entries.some(
        (entry) => entry.type === 'assistant_message' && entry.content[0]?.text === '已收到拒绝',
      );
    });
    const rejectedResult = (await json(`/api/sessions/${sessionId}`)).data.session.entries
      .find((entry) => entry.type === 'tool_result' && entry.callId === 'reject-call-1');
    assert.equal(rejectedResult.status, 'rejected');

    const usedDelete = await json(`/api/models/${modelId}`, { method: 'DELETE' });
    assert.equal(usedDelete.response.status, 409);
    assert.match(usedDelete.data.error, /正被 1 个会话使用/);
    const unusedDelete = await json(`/api/models/${unready.data.model.id}`, { method: 'DELETE' });
    assert.equal(unusedDelete.response.status, 200);

    // 会话 SSE：连接先拿完整快照，之后收到流式事件和消息记录。
    const sse = await openEvents(`${base}/api/sessions/${sessionId}/events`);
    await waitFor(() => sse.events.some((event) => event.type === 'snapshot'));
    assert.equal(sse.events[0].session.id, sessionId);
    assert.equal(sse.events[0].session.continuousMode, false);
    const changeMode = body => json(`/api/sessions/${sessionId}/continuous-mode`, {
      method: 'PUT', body: JSON.stringify(body),
    });
    for (const invalid of [{}, { enabled: 'false' }, { enabled: true, other: 1 }]) {
      assert.equal((await changeMode(invalid)).response.status, 400);
    }
    for (const enabled of [true, false]) {
      assert.deepEqual((await changeMode({ enabled })).data, { continuousMode: enabled });
      await waitFor(() => sse.events.some(e => e.type === 'continuous_mode' && e.continuousMode === enabled));
      const view = (await json(`/api/sessions/${sessionId}`)).data.session;
      assert.equal(view.continuousMode, enabled);
      assert.equal(view.running, false);
    }
    assert.equal((await json('/api/status')).data.mc.ok, true);

    script.push({ content: '第一条回复' });
    const sent = await json(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '你好' }),
    });
    assert.equal(sent.response.status, 200);
    await waitFor(() => sse.events.some(
      (event) => event.type === 'entry'
        && event.entry.type === 'assistant_message'
        && event.entry.content[0]?.text === '第一条回复',
    ));
    assert.equal(sse.events.some((event) => event.type === 'assistant_delta' && event.text === '第一条回复'), true);
    const snapshot = await json(`/api/sessions/${sessionId}`);
    assert.equal(snapshot.data.session.entries.some((entry) => entry.type === 'user_message'), true);
    assert.equal(snapshot.data.session.entries.some(
      (entry) => entry.type === 'assistant_message' && entry.content[0]?.text === '第一条回复',
    ), true);

    // 提问：模型工具调用变成页面待回答项，回答后模型继续。
    script.push({
      content: '',
      toolCalls: [{
        id: 'ask-call-1',
        name: 'ask_user_question',
        arguments: JSON.stringify({
          questions: [{
            id: 'q1',
            question: '选哪个？',
            options: [{ label: 'A' }, { label: 'B' }],
          }],
        }),
      }],
    });
    script.push({ content: '已按你的选择执行' });
    await json(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '问我' }),
    });
    await waitFor(async () => {
      const current = await json(`/api/sessions/${sessionId}`);
      return current.data.session.approval?.callId === 'ask-call-1';
    });
    const askApproved = await json(`/api/sessions/${sessionId}/approvals/ask-call-1/approve`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(askApproved.response.status, 200);
    await waitFor(async () => {
      const current = await json(`/api/sessions/${sessionId}`);
      return current.data.session.question?.callId === 'ask-call-1';
    });
    const pending = (await json(`/api/sessions/${sessionId}`)).data.session.question;
    assert.equal(pending.questions[0].id, 'q1');
    const invalid = await json(`/api/sessions/${sessionId}/questions/ask-call-1/answer`, {
      method: 'POST',
      body: JSON.stringify({ answers: [{ id: 'q1', selected: ['不存在'] }] }),
    });
    assert.equal(invalid.response.status, 400);
    const answered = await json(`/api/sessions/${sessionId}/questions/ask-call-1/answer`, {
      method: 'POST',
      body: JSON.stringify({ answers: [{ id: 'q1', selected: ['A'] }] }),
    });
    assert.equal(answered.response.status, 200);
    await waitFor(async () => {
      const current = await json(`/api/sessions/${sessionId}`);
      return current.data.session.entries.some(
        (entry) => entry.type === 'assistant_message' && entry.content[0]?.text === '已按你的选择执行',
      );
    });

    // 没有删除会话和直接调用工具的接口。
    const deleteResult = await json(`/api/sessions/${sessionId}`, { method: 'DELETE' });
    assert.equal(deleteResult.response.status, 404);
    const toolResult = await json('/api/tools', { method: 'GET' });
    assert.equal(toolResult.response.status, 404);
    const stillThere = await json(`/api/sessions/${sessionId}`);
    assert.equal(stillThere.response.status, 200);

    // 浏览器 CSRF/跨源：其他网页来源不能提交动作。
    const beforeCount = (await json('/api/sessions')).data.sessions.length;
    const evil = await json('/api/sessions', {
      method: 'POST',
      headers: { origin: 'http://evil.example' },
      body: JSON.stringify({}),
    });
    assert.equal(evil.response.status, 403);
    assert.equal((await json('/api/sessions')).data.sessions.length, beforeCount);

    // SSE 关闭不等于停掉会话；会话日志仍可读取。
    await sse.close();
    const log = await fetch(`${base}/api/sessions/${sessionId}/log`);
    assert.equal(log.status, 200);
    const raw = await log.text();
    assert.match(raw, /systemPrompt/);
    assert.match(raw, new RegExp(`"modelId":"${modelId}"`));
    assert.match(raw, /ask_user_question/);
    assert.match(raw, /已按你的选择执行/);
    assert.equal(raw.includes('super-secret-key'), false);

    // 错误 Host 也不接受。
    const wrongHostStatus = await new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: app.port,
        path: '/api/status',
        method: 'GET',
        headers: { host: `localhost:${app.port}` },
      }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(wrongHostStatus, 421);
  } finally {
    await app.stop();
    await new Promise((resolve) => mcServer.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
