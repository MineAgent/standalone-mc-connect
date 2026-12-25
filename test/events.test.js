import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EventHub, EventError } from '../src/events/hub.js';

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
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('等待条件超时');
}

function fakeSession(id, injected, logs) {
  let subscription;
  return {
    id,
    setSubscription(value) { subscription = value; },
    clearSubscription() { subscription = undefined; },
    getSubscription() { return subscription; },
    injectContext(source, content) {
      injected.push({ source, content });
    },
    appendLog(entry) {
      logs.push(entry);
    },
  };
}

function settings(enabled = true) {
  return { value: { eventDeliveryEnabled: enabled } };
}

test('subscription termination translates built-in reasons only at the model boundary', async () => {
  const hub = new EventHub({
    host: '127.0.0.1', port: 3422, batchWindowMs: 20,
    baseUrl: 'http://127.0.0.1:1', luaCommand: 'lua', settings: settings(),
  });
  for (const [reason, expected] of [
    ['达到 max_events', 'max_events reached'],
    ['达到 duration_seconds', 'duration_seconds reached'],
    ['用户在网页关闭了事件投递', 'event delivery disabled by the user in the web UI'],
    ['高级 Lua 进程退出（code 1, signal null）', 'Advanced Lua process exited (code 1, signal null)'],
    ['外部原因原文', '外部原因原文'],
  ]) {
    const injected = [];
    let callbackReason;
    const subscription = {
      id: 'boundary', session: fakeSession('boundary', injected, []), mode: 'advanced',
      lua: {
        async endHandler(options) { callbackReason = options.reason; },
        async dispose() {},
      },
    };
    await hub.endSubscription(subscription, reason, { notify: true });
    assert.equal(callbackReason, reason);
    assert.equal(injected[0].content[0].text,
      `Minecraft event subscription boundary has ended (${expected}). No more events will be received for this subscription. Call subscribe_mc_event again to resume monitoring.`);
  }
});

test('advanced event wrappers and truncation are English while external text is preserved', () => {
  const hub = new EventHub({
    host: '127.0.0.1', port: 3422, batchWindowMs: 20,
    baseUrl: 'http://127.0.0.1:1', luaCommand: 'lua', settings: settings(),
  });
  const injected = [];
  const subscription = { id: 's', session: fakeSession('s', injected, []), delivered: 0 };
  hub.advancedSend(subscription, '外部游戏文本' + 'x'.repeat(20_000));
  assert.match(injected[0].content[0].text, /untrusted in-game data/);
  assert.match(injected[0].content[0].text, /外部游戏文本/);
  assert.match(injected[0].content[0].text, /Content too long; truncated to 20000 characters/);
  hub.advancedForward(subscription, { type: 'chat', message: '原样保留' });
  assert.match(injected[1].content[0].text, /untrusted game data/);
  assert.match(injected[1].content[0].text, /原样保留/);
});

test('common 订阅按批接收游戏事件，关闭监听端口且不把事件当作用户消息', async () => {
  const port = await freePort();
  const hub = new EventHub({
    host: '127.0.0.1',
    port,
    batchWindowMs: 20,
    baseUrl: 'http://127.0.0.1:1',
    luaCommand: 'lua',
    settings: settings(),
  });
  const injected = [];
  const logs = [];
  const session = fakeSession('s1', injected, logs);
  try {
    const result = await hub.start(session, {
      mode: 'common',
      luaScript: undefined,
      eventTypes: ['chat'],
      durationSeconds: 0,
      maxEvents: 0,
    });
    assert.equal(result.status, 'subscribed');
    assert.equal(hub.listening, true);
    assert.equal(session.getSubscription().mode, 'common');
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([
        { type: 'chat', data: { message: 'hello' } },
        { type: 'player_hurt', data: {} },
      ]),
    });
    assert.equal(response.status, 200);
    await waitFor(() => injected.length === 1);
    assert.equal(injected[0].source.kind, 'mc-event');
    assert.equal(injected[0].source.subscriptionId, result.subscription_id);
    assert.match(injected[0].content[0].text, /hello/);
    assert.doesNotMatch(injected[0].content[0].text, /player_hurt/);
    assert.match(injected[0].content[0].text, /untrusted/);
    await hub.stopSession('s1', '测试结束', false);
    await waitFor(() => !hub.listening);
    assert.equal(session.getSubscription(), undefined);
  } finally {
    await hub.dispose();
  }
});

test('advanced 订阅把事件交给 Lua，只有 send 才产生上下文消息', async () => {
  const port = await freePort();
  const hub = new EventHub({
    host: '127.0.0.1',
    port,
    batchWindowMs: 20,
    baseUrl: 'http://127.0.0.1:1',
    luaCommand: 'lua',
    settings: settings(),
  });
  const injected = [];
  const logs = [];
  const session = fakeSession('s2', injected, logs);
  try {
    await hub.start(session, {
      mode: 'advanced',
      luaScript: "function on_event(event) if event.type == 'chat' then send('脚本收到：' .. tostring(event.data.message)) end end",
      eventTypes: null,
      durationSeconds: 0,
      maxEvents: 0,
    });
    await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'chat', data: { message: '你好' } }),
    });
    await waitFor(() => injected.length === 1);
    assert.equal(injected[0].source.kind, 'mc-lua');
    assert.match(injected[0].content[0].text, /脚本收到：你好/);
    await hub.stopSession('s2', '测试结束', false);
    assert.equal(session.getSubscription(), undefined);
  } finally {
    await hub.dispose();
  }
});

test('事件端口拒绝其他网页 Origin 和错误的 Host', async () => {
  const port = await freePort();
  const hub = new EventHub({
    host: '127.0.0.1',
    port,
    batchWindowMs: 20,
    baseUrl: 'http://127.0.0.1:1',
    luaCommand: 'lua',
    settings: settings(),
  });
  const injected = [];
  const session = fakeSession('s3', injected, []);
  try {
    await hub.start(session, {
      mode: 'common',
      eventTypes: null,
      durationSeconds: 0,
      maxEvents: 0,
    });
    const denied = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { origin: 'http://evil.example', 'content-type': 'text/plain' },
      body: JSON.stringify({ type: 'chat', data: { message: 'spoof' } }),
    });
    assert.equal(denied.status, 403);
    const wrongHostStatus = await new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/',
        method: 'POST',
        headers: {
          host: `localhost:${port}`,
          'content-type': 'text/plain',
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ type: 'chat', data: { message: 'spoof' } }));
    });
    assert.equal(wrongHostStatus, 421);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(injected.length, 0);
  } finally {
    await hub.dispose();
  }
});

test('事件总开关关闭后不能开始订阅', async () => {
  const port = await freePort();
  const hub = new EventHub({
    host: '127.0.0.1',
    port,
    batchWindowMs: 20,
    baseUrl: 'http://127.0.0.1:1',
    luaCommand: 'lua',
    settings: settings(false),
  });
  try {
    await assert.rejects(
      hub.start(fakeSession('s4', [], []), {
        mode: 'common',
        eventTypes: null,
        durationSeconds: 0,
        maxEvents: 0,
      }),
      (error) => error instanceof EventError && /Event delivery is currently disabled/.test(error.message),
    );
  } finally {
    await hub.dispose();
  }
});
