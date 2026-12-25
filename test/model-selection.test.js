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

async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('等待条件超时');
}

test('在开始会话时选择模型；两个会话分别使用各自模型的地址、模型名和 Key', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mineagent-mc-models-test-'));
  const calls = [];
  const llmCall = async ({ settings, onText }) => {
    calls.push({
      id: settings.id,
      name: settings.name,
      baseUrl: settings.baseUrl,
      model: settings.model,
      apiKey: settings.apiKey,
      reasoningEffort: settings.reasoningEffort,
    });
    const answer = `来自 ${settings.name}`;
    onText(answer);
    return { content: answer, reasoning: '', toolCalls: [] };
  };
  const app = new Application({
    config: {
      host: '127.0.0.1',
      port: 0,
      dataDir: root,
      sessionsDir: join(root, 'sessions'),
      settingsPath: join(root, 'settings.json'),
      mcBaseUrl: 'http://127.0.0.1:1',
      eventHost: '127.0.0.1',
      eventPort: await freePort(),
      batchWindowMs: 20,
      luaCommand: 'lua',
      sessionEventCatalogUrl: 'http://127.0.0.1:1/evt/',
    },
    llmCall,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  await app.start();
  const json = async (path, options = {}) => {
    const response = await fetch(`${app.url}${path}`, {
      ...options,
      headers: {
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.headers ?? {}),
      },
    });
    return { status: response.status, data: await response.json() };
  };
  try {
    const a = await json('/api/models', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Model A',
        baseUrl: 'http://127.0.0.1:4101/v1',
        model: 'provider-a',
        apiKey: 'key-a',
        supportsImages: true,
        reasoningEffort: 'high',
      }),
    });
    const b = await json('/api/models', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Model B',
        baseUrl: 'http://127.0.0.1:4102/v1',
        model: 'provider-b',
        apiKey: 'key-b',
        supportsImages: false,
        reasoningEffort: '',
      }),
    });
    const aId = a.data.model.id;
    const bId = b.data.model.id;
    const sessionA = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId: aId, eventPort: await freePort() }),
    });
    const sessionB = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId: bId, eventPort: await freePort() }),
    });
    assert.equal(sessionA.data.session.model.id, aId);
    assert.equal(sessionA.data.session.imagePolicy, true);
    assert.match(sessionA.data.session.systemPrompt, /You are controlling the local Minecraft/);
    assert.equal(sessionA.data.session.systemPrompt.includes('你只有下面这些游戏工具'), false);
    assert.equal(sessionB.data.session.model.id, bId);
    assert.equal(sessionB.data.session.imagePolicy, false);
    assert.equal('apiKey' in sessionA.data.session.model, false);

    await json(`/api/sessions/${sessionA.data.session.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'A 的任务' }),
    });
    await json(`/api/sessions/${sessionB.data.session.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'B 的任务' }),
    });
    await waitFor(async () => {
      const sa = (await json(`/api/sessions/${sessionA.data.session.id}`)).data.session;
      const sb = (await json(`/api/sessions/${sessionB.data.session.id}`)).data.session;
      return sa.entries.some((entry) => entry.content?.[0]?.text === '来自 Model A')
        && sb.entries.some((entry) => entry.content?.[0]?.text === '来自 Model B');
    });
    assert.deepEqual(calls.sort((x, y) => x.name.localeCompare(y.name)), [
      {
        id: aId,
        name: 'Model A',
        baseUrl: 'http://127.0.0.1:4101/v1',
        model: 'provider-a',
        apiKey: 'key-a',
        reasoningEffort: 'high',
      },
      {
        id: bId,
        name: 'Model B',
        baseUrl: 'http://127.0.0.1:4102/v1',
        model: 'provider-b',
        apiKey: 'key-b',
        reasoningEffort: '',
      },
    ]);
    const list = await json('/api/sessions');
    assert.equal(list.data.sessions.find((session) => session.id === sessionA.data.session.id).modelName, 'Model A');
    // 已用于会话的模型不允许删除，但可以编辑 Key。
    const deleteA = await json(`/api/models/${aId}`, { method: 'DELETE' });
    assert.equal(deleteA.status, 409);
    const editA = await json(`/api/models/${aId}`, {
      method: 'PATCH',
      body: JSON.stringify({ apiKey: 'rotated-key' }),
    });
    assert.equal(editA.status, 200);
    assert.equal(editA.data.model.hasApiKey, true);
    // 当前会话选择的是创建时固定的那个模型，设置读取不会回传 Key。
    const settings = await json('/api/settings');
    assert.equal(settings.data.settings.models.some((model) => 'apiKey' in model), false);

    // 预设 prompt 完全替换系统 prompt；工具定义仍由程序提供。
    const prompt = await json('/api/prompts', {
      method: 'POST',
      body: JSON.stringify({
        name: '自定义规则',
        content: 'CUSTOM SYSTEM PROMPT：只按我的规则行动。',
      }),
    });
    assert.equal(prompt.status, 200);
    assert.equal(prompt.data.prompt.name, '自定义规则');
    const promptId = prompt.data.prompt.id;
    const promptSettingsAfterCreate = await json('/api/settings');
    assert.equal(
      promptSettingsAfterCreate.data.settings.prompts.find((item) => item.id === promptId).content,
      'CUSTOM SYSTEM PROMPT：只按我的规则行动。',
    );
    const sessionC = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId: aId, promptId, eventPort: await freePort() }),
    });
    assert.equal(sessionC.status, 200);
    assert.equal(sessionC.data.session.systemPrompt, 'CUSTOM SYSTEM PROMPT：只按我的规则行动。');
    const rawPromptLog = await (await fetch(
      `${app.url}/api/sessions/${sessionC.data.session.id}/log`,
    )).text();
    assert.match(rawPromptLog, /"tools":\[/);
    assert.match(rawPromptLog, /mc_request/);
    assert.match(rawPromptLog, /CUSTOM SYSTEM PROMPT/);
    const missingPrompt = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId: aId, promptId: 'missing-prompt' }),
    });
    assert.equal(missingPrompt.status, 400);
    assert.match(missingPrompt.data.error, /预设 prompt 不存在/);
    await json(`/api/prompts/${promptId}`, {
      method: 'PATCH',
      body: JSON.stringify({ content: '更新后的系统 prompt。' }),
    });
    // 已创建会话保留创建时的完整系统 prompt；之后创建的会话采用新内容。
    assert.equal(
      (await json(`/api/sessions/${sessionC.data.session.id}`)).data.session.systemPrompt,
      'CUSTOM SYSTEM PROMPT：只按我的规则行动。',
    );
    const sessionD = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId: aId, promptId, eventPort: await freePort() }),
    });
    assert.equal(sessionD.data.session.systemPrompt, '更新后的系统 prompt。');
    const deletePrompt = await json(`/api/prompts/${promptId}`, { method: 'DELETE' });
    assert.equal(deletePrompt.status, 200);
    assert.equal(deletePrompt.data.settings.prompts.length, 0);
    assert.equal(
      (await json(`/api/sessions/${sessionC.data.session.id}`)).data.session.systemPrompt,
      'CUSTOM SYSTEM PROMPT：只按我的规则行动。',
    );
    const deletedPrompt = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ modelId: aId, promptId, eventPort: await freePort() }),
    });
    assert.equal(deletedPrompt.status, 400);
    const promptSettings = await json('/api/settings');
    assert.equal(Array.isArray(promptSettings.data.settings.prompts), true);
  } finally {
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
