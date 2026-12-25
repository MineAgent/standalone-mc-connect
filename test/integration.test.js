import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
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

async function waitFor(predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('等待条件超时');
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mineagent-mc-integration-test-'));
  const mcServer = createServer((request, response) => {
    if (request.url === '/aif/info') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: { x: 7, y: 64, z: 9 } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok');
  });
  await new Promise((resolve) => mcServer.listen(0, '127.0.0.1', resolve));
  const mcUrl = `http://127.0.0.1:${mcServer.address().port}`;
  const eventPort = await freePort();
  const script = [];
  const messages = [];
  const llmCall = async ({ messages: inputMessages, onText }) => {
    messages.push(inputMessages);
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
    return { status: response.status, data: await response.json() };
  };
  const added = await json('/api/models', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Integration fake',
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'fake',
      apiKey: 'secret',
      supportsImages: false,
    }),
  });
  const modelId = added.data.model.id;
  return {
    root,
    app,
    base,
    json,
    script,
    messages,
    eventPort,
    mcUrl,
    modelId,
    async close() {
      await app.stop();
      await new Promise((resolve) => mcServer.close(resolve));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('真实后台 mc_request 完成后唤醒 Agent，服务侧不需要额外轮询', async () => {
  const env = await setup();
  try {
    const created = await env.json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId: env.modelId }),
    });
    const id = created.data.session.id;
    env.script.push({
      content: '',
      toolCalls: [{ id: 'mc-1', name: 'mc_request', arguments: '{"endpoint":"/aif/info"}' }],
    });
    env.script.push({ content: '已发出请求' });
    env.script.push({ content: '收到后台结果' });
    await env.json(`/api/sessions/${id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '查位置' }),
    });
    await waitFor(async () => {
      const snapshot = (await env.json(`/api/sessions/${id}`)).data.session;
      return snapshot.approval?.callId === 'mc-1';
    });
    const approved = await env.json(`/api/sessions/${id}/approvals/mc-1/approve`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(approved.status, 200);
    await waitFor(async () => {
      const snapshot = (await env.json(`/api/sessions/${id}`)).data.session;
      return snapshot.entries.some(
        (entry) => entry.type === 'assistant_message' && entry.content[0]?.text === '收到后台结果',
      );
    });
    const snapshot = (await env.json(`/api/sessions/${id}`)).data.session;
    const context = snapshot.entries.find(
      (entry) => entry.type === 'context_message' && entry.source?.kind === 'job',
    );
    assert.match(context.content[0].text, /"x":7/);
    const raw = await (await fetch(`${env.base}/api/sessions/${id}/log`)).text();
    assert.match(raw, /Background tool mc_request/);
    assert.equal(env.messages.at(-1).at(-1).role, 'user');
    assert.match(env.messages.at(-1).at(-1).content, /"x":7/);
  } finally {
    await env.close();
  }
});

test('订阅工具打开真实事件端口，游戏事件到达后唤醒 Agent', async () => {
  const env = await setup();
  try {
    const created = await env.json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId: env.modelId }),
    });
    const id = created.data.session.id;
    env.script.push({
      content: '',
      toolCalls: [{
        id: 'sub-1',
        name: 'subscribe_mc_event',
        arguments: JSON.stringify({
          action: 'start',
          mode: 'common',
          event_types: ['chat'],
        }),
      }],
    });
    env.script.push({ content: '已订阅' });
    env.script.push({ content: '看到聊天事件了' });
    await env.json(`/api/sessions/${id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '订阅聊天' }),
    });
    await waitFor(async () => {
      const snapshot = (await env.json(`/api/sessions/${id}`)).data.session;
      return snapshot.approval?.callId === 'sub-1';
    });
    const approved = await env.json(`/api/sessions/${id}/approvals/sub-1/approve`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(approved.status, 200);
    await waitFor(async () => {
      const snapshot = (await env.json(`/api/sessions/${id}`)).data.session;
      return snapshot.subscription?.subscription_id !== undefined;
    });
    const eventResponse = await fetch(`http://127.0.0.1:${env.eventPort}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'chat', data: { message: '村民在说话' } }),
    });
    assert.equal(eventResponse.status, 200);
    await waitFor(async () => {
      const snapshot = (await env.json(`/api/sessions/${id}`)).data.session;
      return snapshot.entries.some(
        (entry) => entry.type === 'assistant_message' && entry.content[0]?.text === '看到聊天事件了',
      );
    });
    const raw = await (await fetch(`${env.base}/api/sessions/${id}/log`)).text();
    assert.match(raw, /村民在说话/);
    assert.match(raw, /mc-event/);
  } finally {
    await env.close();
  }
});
