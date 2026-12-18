import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentSession, SessionError } from '../src/agent/session.js';
import { Settings } from '../src/settings.js';
import { SessionLog } from '../src/sessions/log.js';
import { buildToolDefinitions } from '../src/tools/definitions.js';

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'mineagent-mc-agent-test-'));
}

function settingsAt(root, overrides = {}) {
  const settings = new Settings(join(root, 'settings.json'));
  settings.updateModel('default', {
    name: 'Fake model',
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'fake-model',
    apiKey: 'test-key',
    supportsImages: false,
    ...overrides,
  });
  return settings;
}

function fakeEventHub() {
  let active = false;
  return {
    status(id) {
      return active
        ? { status: 'active', subscription_id: 's', mode: 'common', enabled: true, listening: true }
        : { status: 'inactive', enabled: true, listening: false };
    },
    listenerStatus() {
      return { enabled: true, listening: active, subscriptions: active ? 1 : 0 };
    },
    async stopSession() {
      const had = active;
      active = false;
      return had;
    },
    setActive(value) {
      active = value;
    },
  };
}

function makeSession({ root, llmCall, tools, supportsImages = false }) {
  const settings = settingsAt(root, { supportsImages });
  const eventHub = fakeEventHub();
  const log = SessionLog.create(root, {
    systemPrompt: 'SYSTEM',
    tools: buildToolDefinitions(),
    imagePolicy: supportsImages,
    modelId: 'default',
  });
  const session = new AgentSession({ log, settings, tools, eventHub, llmCall });
  return { session, settings, eventHub, log };
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('等待条件超时');
}

test('Agent 按顺序调用工具并把模型步骤、工具参数和结果写进会话', async () => {
  const root = tempRoot();
  try {
    const seen = [];
    let round = 0;
    const llmCall = async ({ messages, onText }) => {
      seen.push(messages);
      round += 1;
      if (round === 1) {
        onText('我先试一下');
        return {
          content: '我先试一下',
          reasoning: '',
          toolCalls: [{ id: 'call-1', name: 'wait', arguments: '{"waitMs":10}' }],
        };
      }
      const hasTool = messages.some((message) => message.role === 'tool' && message.tool_call_id === 'call-1');
      assert.equal(hasTool, true);
      onText('完成');
      return { content: '完成', reasoning: '', toolCalls: [] };
    };
    const tools = {
      async execute(name, args, ctx) {
        assert.equal(name, 'wait');
        assert.deepEqual(args, { waitMs: 10 });
        assert.equal(ctx.callId, 'call-1');
        return { content: [{ type: 'text', text: '已提交 wait' }], meta: { async: true } };
      },
    };
    const { session, log } = makeSession({ root, llmCall, tools });
    const entry = session.sendUserMessage('测试');
    assert.equal(entry.type, 'user_message');
    await session.activePromise;
    assert.equal(session.status, 'idle');
    assert.equal(session.active, false);

    const assistant = log.entries.filter((item) => item.type === 'assistant_message');
    assert.equal(assistant.length, 2);
    assert.equal(assistant[0].tool_calls[0].arguments, '{"waitMs":10}');
    assert.equal(assistant[0].model, 'fake-model');
    const result = log.entries.find((item) => item.type === 'tool_result');
    assert.equal(result.callId, 'call-1');
    assert.equal(result.content[0].text, '已提交 wait');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].at(0).role, 'system');
    assert.equal(seen[1].at(-1).role, 'tool');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ask_user_question 暂停运行直到网页回答，回答进入工具结果', async () => {
  const root = tempRoot();
  try {
    let round = 0;
    const llmCall = async () => {
      round += 1;
      if (round === 1) {
        return {
          content: '',
          reasoning: '',
          toolCalls: [{ id: 'ask-1', name: 'ask_user_question', arguments: '{}' }],
        };
      }
      return { content: '收到你的选择', reasoning: '', toolCalls: [] };
    };
    const tools = {
      async execute(name, args, ctx) {
        assert.equal(name, 'ask_user_question');
        const content = await ctx.session.askUser('ask-1', [{
          id: 'q1',
          question: '选哪个？',
          options: [{ label: 'A' }, { label: 'B' }],
        }], ctx.signal);
        return { content };
      },
    };
    const { session, log } = makeSession({ root, llmCall, tools });
    session.sendUserMessage('问我');
    await waitFor(() => session.pendingQuestion?.callId === 'ask-1');
    assert.equal(session.status, 'waiting_user');
    assert.equal(session.snapshot().question.questions[0].id, 'q1');
    session.answerQuestion('ask-1', [{ id: 'q1', selected: ['A'] }]);
    await session.activePromise;
    assert.equal(session.pendingQuestion, undefined);
    const result = log.entries.find((item) => item.type === 'tool_result' && item.callId === 'ask-1');
    assert.match(result.content[0].text, /"selected":\["A"\]/);
    assert.equal(session.status, 'idle');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('后台任务完成会作为上下文消息唤醒一个新的 Agent 运行', async () => {
  const root = tempRoot();
  try {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let calls = 0;
    const llmCall = async ({ messages, onText }) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: '',
          reasoning: '',
          toolCalls: [{ id: 'job-1', name: 'mc_request', arguments: '{}' }],
        };
      }
      if (calls === 2) {
        return { content: '等后台结果', reasoning: '', toolCalls: [] };
      }
      const last = messages.at(-1);
      assert.equal(last.role, 'user');
      assert.match(last.content, /后台工具 mc_request/);
      onText('后台完成');
      return { content: '后台完成', reasoning: '', toolCalls: [] };
    };
    const tools = {
      async execute(name, args, ctx) {
        const job = ctx.session.startJob('mc_request', async () => {
          await gate;
          return { content: [{ type: 'text', text: '游戏返回 42' }] };
        });
        return {
          content: [{ type: 'text', text: `已提交 ${job.id}` }],
          meta: { async: true, jobId: job.id },
        };
      },
    };
    const { session, log } = makeSession({ root, llmCall, tools });
    session.sendUserMessage('提交任务');
    await session.activePromise;
    assert.equal(calls, 2);
    assert.equal(session.status, 'idle');
    release();
    await waitFor(() => calls === 3 && session.status === 'idle' && !session.active);
    const context = log.entries.find((item) => item.type === 'context_message');
    assert.equal(context.source.kind, 'job');
    assert.match(context.content[0].text, /游戏返回 42/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('未配置模型时拒绝发送，不把无法处理的用户消息写进日志', () => {
  const root = tempRoot();
  try {
    const settings = new Settings(join(root, 'settings.json'));
    const log = SessionLog.create(root, {
      systemPrompt: 'SYSTEM',
      tools: buildToolDefinitions(),
      imagePolicy: false,
    });
    const session = new AgentSession({
      log,
      settings,
      tools: { execute: async () => ({ content: [] }) },
      eventHub: fakeEventHub(),
      llmCall: async () => { throw new Error('不应调用'); },
    });
    assert.throws(
      () => session.sendUserMessage('hi'),
      (error) => error instanceof SessionError && /还没有配置 API Key/.test(error.message),
    );
    assert.equal(log.entries.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('会话启用图片后，当前模型关闭图片能力时拒绝继续而不是删图', () => {
  const root = tempRoot();
  try {
    const { session } = makeSession({
      root,
      supportsImages: true,
      tools: { execute: async () => ({ content: [] }) },
      llmCall: async () => { throw new Error('不应调用'); },
    });
    session.settings.updateModel('default', { supportsImages: false });
    assert.throws(
      () => session.sendUserMessage('继续'),
      (error) => error instanceof SessionError && /不会删除旧历史中的图片/.test(error.message),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('停止会中止模型流、记录停止并保持会话可继续', async () => {
  const root = tempRoot();
  try {
    let started;
    const streamStarted = new Promise((resolve) => { started = resolve; });
    const llmCall = async ({ signal, onText }) => {
      onText('半截');
      started();
      await new Promise((_resolve, reject) => {
        const abort = () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      });
      return { content: 'never', reasoning: '', toolCalls: [] };
    };
    const { session, log } = makeSession({
      root,
      llmCall,
      tools: { execute: async () => ({ content: [] }) },
    });
    session.sendUserMessage('开始');
    await streamStarted;
    await session.stop();
    assert.equal(session.status, 'idle');
    assert.equal(session.active, false);
    assert.equal(log.entries.some((entry) => entry.type === 'assistant_message'), false);
    assert.equal(log.entries.filter((entry) => entry.type === 'run_finished').at(-1).status, 'stopped');
    assert.match(log.entries.at(-1).content[0].text, /用户停止了会话当前活动/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('旧会话没有 modelId 时回退到 default 模型，会话快照显示实际使用的模型', async () => {
  const root = tempRoot();
  try {
    const settings = settingsAt(root);
    const seen = [];
    const log = SessionLog.create(root, {
      systemPrompt: 'SYSTEM',
      tools: buildToolDefinitions(),
      imagePolicy: false,
    });
    const session = new AgentSession({
      log,
      settings,
      tools: { execute: async () => ({ content: [] }) },
      eventHub: fakeEventHub(),
      llmCall: async ({ settings: model }) => {
        seen.push(model);
        return { content: '继续旧会话', reasoning: '', toolCalls: [] };
      },
    });
    session.sendUserMessage('继续');
    await session.activePromise;
    assert.equal(seen[0].id, 'default');
    assert.equal(seen[0].model, 'fake-model');
    assert.equal(session.snapshot().model.id, 'default');
    assert.equal(session.snapshot().model.ready, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('助手给出最终回答后又有异步消息到达时，下一轮请求带回该回答的思考字段', async () => {
  const root = tempRoot();
  try {
    const settings = settingsAt(root);
    const log = SessionLog.create(root, {
      systemPrompt: 'SYSTEM',
      tools: buildToolDefinitions(),
      imagePolicy: false,
      modelId: 'default',
    });
    const calls = [];
    let session;
    const llmCall = async ({ messages }) => {
      calls.push(structuredClone(messages));
      if (calls.length === 1) {
        // 模拟模型请求进行中后台异步结果到达，令本轮在最终回答后仍有待处理消息。
        session.injectContext({ kind: 'test-async' }, [{ type: 'text', text: '异步结果' }]);
        return { content: '第一段最终回答', reasoning: '第一段思考', toolCalls: [] };
      }
      return { content: '第二段回答', reasoning: '', toolCalls: [] };
    };
    session = new AgentSession({
      log,
      settings,
      tools: { execute: async () => ({ content: [] }) },
      eventHub: fakeEventHub(),
      llmCall,
    });
    session.sendUserMessage('开始');
    await session.activePromise;
    assert.equal(calls.length, 2);
    const previousAnswer = calls[1].find(
      (message) => message.role === 'assistant' && message.content === '第一段最终回答',
    );
    assert.equal(previousAnswer.reasoning_content, '第一段思考');
    assert.equal(calls[1].some((message) => message.content === '异步结果'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
