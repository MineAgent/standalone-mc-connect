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

function sseFrame(value) {
  return `data: ${JSON.stringify(value)}\n\n`;
}

test('真实 HTTP 模型接口路径：流式工具调用、页面回答、工具结果回传和最终回复', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mineagent-mc-fullstack-test-'));
  const modelCalls = [];
  const modelServer = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      modelCalls.push(body);
      const last = body.messages.at(-1);
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      if (last?.role === 'user' && typeof last.content === 'string' && last.content.startsWith('ASK')) {
        const args = JSON.stringify({
          questions: [{
            id: 'q1',
            question: '继续吗？',
            options: [{ label: '继续 (Recommended)' }, { label: '停止' }],
          }],
        });
        // 多个帧在一次写入中到达，覆盖流解析器对多帧同块的处理。
        response.end([
          sseFrame({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'model-ask-call',
                  type: 'function',
                  function: { name: 'ask_user_question', arguments: args },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          }),
          'data: [DONE]\n\n',
        ].join(''));
        return;
      }
      const answer = last?.role === 'tool'
        ? `已收到回答：${last.content}`
        : '普通回复';
      const pieces = [...answer.matchAll(/.{1,5}/gu)].map((match) => match[0]);
      response.end([
        ...pieces.map((text) => sseFrame({ choices: [{ delta: { content: text } }] })),
        sseFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ].join(''));
    });
  });
  await new Promise((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  const modelPort = modelServer.address().port;
  const eventPort = await freePort();
  const mcServer = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok');
  });
  await new Promise((resolve) => mcServer.listen(0, '127.0.0.1', resolve));
  const app = new Application({
    config: {
      host: '127.0.0.1',
      port: 0,
      dataDir: root,
      sessionsDir: join(root, 'sessions'),
      settingsPath: join(root, 'settings.json'),
      mcBaseUrl: `http://127.0.0.1:${mcServer.address().port}`,
      eventHost: '127.0.0.1',
      eventPort,
      batchWindowMs: 20,
      luaCommand: 'lua',
      sessionEventCatalogUrl: 'http://127.0.0.1:1/evt/',
    },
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
  try {
    const added = await json('/api/models', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Fullstack fake',
        baseUrl: `http://127.0.0.1:${modelPort}/v1`,
        model: 'fake-http-model',
        apiKey: 'fake-key',
        supportsImages: false,
      }),
    });
    const modelId = added.data.model.id;
    const created = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId }),
    });
    const id = created.data.session.id;
    const sent = await json(`/api/sessions/${id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'ASK fullstack' }),
    });
    assert.equal(sent.status, 200);
    await waitFor(async () => {
      const snapshot = (await json(`/api/sessions/${id}`)).data.session;
      return snapshot.approval?.callId === 'model-ask-call';
    });
    const approved = await json(`/api/sessions/${id}/approvals/model-ask-call/approve`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(approved.status, 200);
    await waitFor(async () => {
      const snapshot = (await json(`/api/sessions/${id}`)).data.session;
      return snapshot.question?.callId === 'model-ask-call';
    });
    assert.equal(modelCalls.length, 1);
    assert.equal(modelCalls[0].tools.some((tool) => tool.function.name === 'ask_user_question'), true);
    assert.equal(modelCalls[0].messages.at(-1).content, 'ASK fullstack');
    const answered = await json(`/api/sessions/${id}/questions/model-ask-call/answer`, {
      method: 'POST',
      body: JSON.stringify({ answers: [{ id: 'q1', selected: ['继续 (Recommended)'] }] }),
    });
    assert.equal(answered.status, 200);
    await waitFor(async () => {
      const snapshot = (await json(`/api/sessions/${id}`)).data.session;
      return snapshot.status === 'idle'
        && snapshot.entries.some(
          (entry) => entry.type === 'assistant_message'
            && entry.content[0]?.text?.startsWith('已收到回答：'),
        );
    });
    assert.equal(modelCalls.length, 2);
    assert.equal(modelCalls[1].messages.some((message) => message.role === 'tool'), true);
    assert.match(modelCalls[1].messages.at(-1).content, /继续 \(Recommended\)/);
    const log = await (await fetch(`${base}/api/sessions/${id}/log`)).text();
    assert.match(log, /model-ask-call/);
    assert.match(log, /已收到回答/);
  } finally {
    await app.stop();
    await new Promise((resolve) => modelServer.close(resolve));
    await new Promise((resolve) => mcServer.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
