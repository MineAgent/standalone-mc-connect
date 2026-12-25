import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentSession, SessionError } from '../src/agent/session.js';
import { streamChat } from '../src/llm/client.js';
import { Settings } from '../src/settings.js';
import { SessionLog } from '../src/sessions/log.js';
import { buildToolDefinitions } from '../src/tools/definitions.js';
import { ToolRuntime } from '../src/tools/runtime.js';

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
    tools: buildToolDefinitions(), eventPort: 3422,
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

function autoApproveAll(session) {
  const listener = (event) => {
    if (event.type === 'approval' && event.approval) session.approveToolCall(event.approval.callId);
  };
  session.on('event', listener);
  return () => session.off('event', listener);
}

function continuousFixture(t, llmCall) {
  const root = tempRoot();
  const tools = new ToolRuntime({ baseUrl: 'http://127.0.0.1:3420' });
  const { session } = makeSession({ root, tools, llmCall });
  t.after(async () => {
    await session.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  return session;
}

const finished = { content: '完成', reasoning: '', toolCalls: [] };

test('持续模式：默认关闭，正常结束后续跑，其他输入抢先到达时不重复唤醒', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const session = continuousFixture(t, async ({ messages }) => { calls.push(messages); return finished; });
  const other = continuousFixture(t, async () => finished);
  session.sendUserMessage('开始');
  await session.activePromise;
  session.setContinuousMode(true);
  assert.equal(other.snapshot().continuousMode, false);
  t.mock.timers.tick(2000);
  assert.equal(calls.length, 1);
  session.sendUserMessage('继续');
  await session.activePromise;
  t.mock.timers.tick(500);
  session.injectContext({ kind: 'event' }, [{ type: 'text', text: 'event' }]);
  await session.activePromise;
  t.mock.timers.tick(999);
  assert.equal(calls.length, 3);
  t.mock.timers.tick(1);
  await session.activePromise;
  assert.match(calls[3].at(-1).content, /Automatic wake/);
  assert.equal(await session.stop(), true);
  t.mock.timers.tick(2000);
  assert.equal(calls.length, 4);
  assert.equal(session.continuousMode, false);
});

test('持续模式：wait 优先，到期只唤醒一次，手动关闭不取消 wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let count = 0;
  const session = continuousFixture(t, async () => { count++; return finished; });
  session.setContinuousMode(true);
  const wait = session.startWaitJob(3000);
  session.sendUserMessage('等一下');
  await session.activePromise;
  t.mock.timers.tick(2999);
  assert.equal(count, 1);
  t.mock.timers.tick(1);
  await wait.promise;
  await session.activePromise;
  assert.equal(count, 2);
  t.mock.timers.tick(1000);
  await session.activePromise;
  assert.equal(count, 3);
  const next = session.startWaitJob(2000);
  session.setContinuousMode(false, { fromUser: true });
  t.mock.timers.tick(2000);
  await next.promise;
  await session.activePromise;
  assert.equal(count, 4);
});

test('持续模式工具需审批，拒绝及非法参数不修改状态，批准可开关', async t => {
  const name = 'set_continuous_mode';
  const session = continuousFixture(t, async ({ messages }) => messages.at(-1).role === 'tool'
    ? finished : { content: '', reasoning: '', toolCalls: [{ id: messages.at(-1).content, name, arguments: '{"enabled":true}' }] });
  for (const args of [{ enabled: 1 }, { enabled: true, extra: false }]) {
    await assert.rejects(session.tools.execute(name, args, { session }), /boolean/);
  }
  session.sendUserMessage('reject');
  await waitFor(() => session.pendingApproval);
  session.rejectToolCall('reject');
  await session.activePromise;
  assert.equal(session.continuousMode, false);
  autoApproveAll(session);
  session.sendUserMessage('approve');
  await session.activePromise;
  assert.equal(session.continuousMode, true);
  await session.tools.execute(name, { enabled: false }, { session });
  assert.equal(session.continuousMode, false);
  assert.equal(session.continuationTimer, undefined);
});

test('持续模式：本轮内关闭不会打断或增加模型调用；错误、释放端口和关闭服务取消续跑', async t => {
  let count = 0;
  const session = continuousFixture(t, async () => { count++; return finished; });
  session.setContinuousMode(true);
  session.sendUserMessage('开始');
  session.setContinuousMode(false, { fromUser: true });
  await session.activePromise;
  assert.equal(count, 1);
  assert.equal(session.lastRunStatus, 'finished');
  session.setContinuousMode(true);
  session.sendUserMessage('继续');
  await session.activePromise;
  await session.releaseEventPort();
  assert.equal(session.continuousMode, false);
  assert.throws(() => session.setContinuousMode(true), SessionError);
  session.setEventPort(3422);
  session.setContinuousMode(true);
  session.llmCall = async () => { throw new Error('model failure'); };
  session.sendUserMessage('出错');
  await session.activePromise;
  assert.equal(session.continuousMode, false);
  session.setContinuousMode(true);
  session.llmCall = async () => finished;
  session.sendUserMessage('最后一轮');
  await session.activePromise;
  await session.dispose();
  assert.equal(session.continuationTimer, undefined);
  assert.equal(session.continuousMode, false);
});

test('wait completion and question cancellation use English model-facing text', async () => {
  const root = tempRoot();
  try {
    const { session, log } = makeSession({
      root,
      llmCall: async () => ({ content: '完成', reasoning: '', toolCalls: [] }),
      tools: { execute: async () => ({ content: [] }) },
    });
    const job = session.startWaitJob(1);
    assert.throws(() => session.startWaitJob(1), /already has a pending wait timer/);
    await job.promise;
    await session.activePromise;
    const notice = log.entries.find((entry) => entry.source?.kind === 'job');
    assert.equal(notice.content[0].text,
      `Background tool wait (${job.id}) completed:\n\nWait time elapsed (1ms).`);
    const answer = session.askUser('question', [], new AbortController().signal);
    session.cancelQuestion('question');
    await assert.rejects(answer, { name: 'QuestionCanceledError', message: 'The user canceled the question.' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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
    autoApproveAll(session);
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

test('会话保存模型返回的 token 用量，并以最近一次输入 token 数作为当前上下文用量', async () => {
  const root = tempRoot();
  try {
    let call = 0;
    const llmCall = async ({ onText }) => {
      call += 1;
      const answer = `回复 ${call}`;
      onText(answer);
      return {
        content: answer,
        reasoning: '',
        toolCalls: [],
        usage: call === 1
          ? { prompt_tokens: 1234, completion_tokens: 56, total_tokens: 1290 }
          : { input_tokens: 2400, output_tokens: 30 },
      };
    };
    const { session, log } = makeSession({ root, llmCall });
    assert.equal(session.snapshot().contextTokens, null);

    session.sendUserMessage('第一轮');
    await session.activePromise;
    assert.equal(session.snapshot().contextTokens, 1234);
    assert.deepEqual(
      log.entries.find((entry) => entry.type === 'assistant_message').usage,
      { promptTokens: 1234, completionTokens: 56, totalTokens: 1290 },
    );

    // 流式会话的助手消息也会带用量；没有 usage 的旧助手消息不会让数值归零。
    log.append({
      type: 'assistant_message',
      id: 'legacy-no-usage',
      content: [{ type: 'text', text: '旧记录' }],
      tool_calls: [],
    });
    assert.equal(session.snapshot().contextTokens, 1234);

    session.sendUserMessage('第二轮');
    await session.activePromise;
    assert.equal(session.snapshot().contextTokens, 2400);
    assert.equal(log.summary().contextTokens, 2400);
    const reloaded = SessionLog.load(log.dir);
    assert.equal(reloaded.summary().contextTokens, 2400);
    const latest = reloaded.entries.filter((entry) => entry.type === 'assistant_message').at(-1);
    assert.deepEqual(latest.usage, { promptTokens: 2400, completionTokens: 30, totalTokens: 2430 });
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
    autoApproveAll(session);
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
      assert.match(last.content, /Background tool mc_request/);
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
    autoApproveAll(session);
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
      tools: buildToolDefinitions(), eventPort: 3422,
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

test('模型流中断只重试当前步骤，不重复工具或提交残缺输出', async () => {
  const root = tempRoot();
  try {
    let executions = 0;
    const requests = [];
    const { session, log } = makeSession({
      root,
      tools: { execute: async () => {
        executions++;
        return { content: [{ type: 'text', text: 'done' }] };
      } },
      llmCall: (options) => streamChat({ ...options, fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        if (requests.length === 1) return Response.json({ choices: [{ message: {
          tool_calls: [{ id: 'first', function: { name: 'mc_player', arguments: '{}' } }],
        } }] });
        if (requests.length === 2) return new Response('data: {"choices":[{"delta":{"content":"残片"}}]}\n\n');
        return Response.json({ choices: [{ message: { content: '成功' } }] });
      } }),
    });
    autoApproveAll(session);
    session.sendUserMessage('执行');
    await session.activePromise;
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1], requests[2]);
    assert.equal(executions, 1);
    assert.deepEqual(log.entries.filter((e) => e.type === 'assistant_message').map((e) => e.content[0]?.text), [undefined, '成功']);
    assert.equal(session.status, 'idle');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('重试等待期间停止会取消后续请求，并保留排队的上下文', async () => {
  const root = tempRoot();
  try {
    let calls = 0;
    const { session, log } = makeSession({
      root, tools: {},
      llmCall: (options) => streamChat({ ...options, fetchImpl: async () => {
        calls++;
        throw new TypeError('fetch failed');
      } }),
    });
    let waiting = false;
    session.on('event', (event) => {
      if (event.type === 'run' && event.message?.includes('重试')) waiting = true;
    });
    session.sendUserMessage('执行');
    await waitFor(() => waiting);
    const pending = session.injectContext({ kind: 'mc-event' }, [{ type: 'text', text: '事件' }]);
    await session.stop();
    assert.equal(calls, 1);
    assert.equal(session.status, 'idle');
    assert.equal(log.entries.filter((e) => e.pendingId === pending.id).length, 1);
    assert.equal(log.entries.find((e) => e.type === 'run_finished').status, 'stopped');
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
    assert.match(log.entries.at(-1).content[0].text, /The user stopped the current session activity/);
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
      tools: buildToolDefinitions(), eventPort: 3422,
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
      tools: buildToolDefinitions(), eventPort: 3422,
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


test('运行中收到的用户消息和订阅事件先记 pending_input，当前步骤结束后按顺序提交', async () => {
  const root = tempRoot();
  try {
    let calls = 0;
    let session;
    let pendingUser;
    let pendingContext;
    const seen = [];
    const llmCall = async ({ messages, onText }) => {
      calls += 1;
      seen.push(structuredClone(messages));
      if (calls === 1) {
        assert.equal(messages.at(-1).content, '消息1');
        pendingUser = session.sendUserMessage('消息2');
        pendingContext = session.injectContext(
          { kind: 'mc-event', subscriptionId: 'sub-1' },
          [{ type: 'text', text: '订阅事件上下文' }],
        );
        assert.equal(pendingUser.type, 'pending_input');
        assert.equal(pendingUser.kind, 'user');
        assert.equal(pendingContext.type, 'pending_input');
        assert.equal(pendingContext.kind, 'context');
        // 当前请求在消息2和事件到达前已发出，不能把它们塞进这次上下文。
        assert.equal(messages.some((message) => message.content === '消息2'), false);
        onText('先调用工具');
        return {
          content: '先调用工具',
          reasoning: '步骤思考',
          toolCalls: [{ id: 'call-steer', name: 'wait', arguments: '{"waitMs":1}' }],
        };
      }
      assert.equal(calls, 2);
      assert.deepEqual(messages.slice(-4).map((message) => message.role), [
        'assistant',
        'tool',
        'user',
        'user',
      ]);
      assert.equal(messages.at(-2).content, '消息2');
      assert.equal(messages.at(-1).content, '订阅事件上下文');
      assert.equal(messages.at(-4).reasoning_content, '步骤思考');
      return { content: '完成', reasoning: '', toolCalls: [] };
    };
    const tools = {
      async execute(name, args, ctx) {
        assert.equal(name, 'wait');
        assert.equal(ctx.callId, 'call-steer');
        return { content: [{ type: 'text', text: '工具结果' }] };
      },
    };
    const made = makeSession({ root, llmCall, tools });
    session = made.session;
    autoApproveAll(session);
    const first = session.sendUserMessage('消息1');
    assert.equal(first.type, 'user_message');
    await session.activePromise;
    assert.equal(calls, 2);
    assert.equal(session.status, 'idle');

    const entries = made.log.entries;
    const pendingUserIndex = entries.findIndex((entry) => entry.type === 'pending_input' && entry.kind === 'user');
    const pendingContextIndex = entries.findIndex((entry) => entry.type === 'pending_input' && entry.kind === 'context');
    const assistantIndex = entries.findIndex((entry) => entry.type === 'assistant_message');
    const toolResultIndex = entries.findIndex((entry) => entry.type === 'tool_result');
    const committedUserIndex = entries.findIndex((entry) => entry.type === 'user_message' && entry.pendingId === pendingUser.id);
    const committedContextIndex = entries.findIndex((entry) => entry.type === 'context_message' && entry.pendingId === pendingContext.id);
    assert.ok(pendingUserIndex >= 0 && pendingContextIndex > pendingUserIndex);
    assert.ok(assistantIndex > pendingContextIndex);
    assert.ok(toolResultIndex > assistantIndex);
    assert.ok(committedUserIndex > toolResultIndex);
    assert.ok(committedContextIndex > committedUserIndex);
    assert.equal(entries[committedUserIndex].content[0].text, '消息2');
    assert.equal(entries[committedContextIndex].source.kind, 'mc-event');

    const started = entries.filter((entry) => entry.type === 'assistant_started');
    assert.equal(started.length, 2);
    assert.equal(started[0].model, 'fake-model');
    assert.equal(entries.filter((entry) => entry.type === 'assistant_finished').length, 0);
    assert.equal(entries.filter((entry) => entry.type === 'assistant_message')[0].streamId, started[0].streamId);
    // 发给模型的第二次请求来自正式记录顺序，不包含 pending_input 生命周期记录。
    assert.equal(seen.length, 2);
    assert.equal(seen[0].length, 2);
    assert.deepEqual(seen[1].slice(1).map((message) => message.role), ['user', 'assistant', 'tool', 'user', 'user']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('思考中停止时只取消排队的用户消息，保留注入上下文供续聊且不自动唤醒', async () => {
  const root = tempRoot();
  try {
    let releaseStarted;
    const started = new Promise((resolve) => { releaseStarted = resolve; });
    let session;
    const seen = [];
    const llmCall = async ({ signal, messages }) => {
      seen.push(messages);
      if (seen.length > 1) return { content: '已继续', reasoning: '', toolCalls: [] };
      releaseStarted();
      await new Promise((_resolve, reject) => {
        const abort = () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      });
      return { content: 'never', reasoning: '', toolCalls: [] };
    };
    const made = makeSession({
      root,
      llmCall,
      tools: { execute: async () => ({ content: [] }) },
    });
    session = made.session;
    session.sendUserMessage('消息1');
    await started;
    const event = session.injectContext({ kind: 'mc-event', subscriptionId: 's' }, [{ type: 'text', text: '聊天事件' }]);
    const pending = session.sendUserMessage('等待中被停止');
    const result = session.injectContext({ kind: 'tool', jobId: 'j' }, [{ type: 'text', text: '工具结果' }]);
    assert.equal(pending.type, 'pending_input');
    await session.stop();
    const entries = made.log.entries;
    const committed = entries.filter((entry) => entry.type === 'context_message' && entry.pendingId);
    assert.deepEqual(committed.map((entry) => entry.pendingId), [event.id, result.id]);
    assert.deepEqual(committed.map((entry) => entry.source), [event.source, result.source]);
    assert.equal(seen.length, 1);
    assert.equal(session.active, false);
    assert.equal(entries.some((entry) => entry.type === 'user_message' && entry.content[0]?.text === '等待中被停止'), false);
    const discarded = entries.find((entry) => entry.type === 'pending_discarded');
    assert.deepEqual(discarded.pendingIds, [pending.id]);
    const finished = entries.find((entry) => entry.type === 'assistant_finished');
    assert.equal(finished.status, 'aborted');
    assert.equal(entries.some((entry) => entry.type === 'run_finished' && entry.status === 'stopped'), true);
    assert.match(entries.at(-1).content[0].text, /The user stopped the current session activity/);
    const reloaded = SessionLog.load(made.log.dir);
    assert.deepEqual(reloaded.entries.filter((entry) => entry.pendingId).map((entry) => entry.pendingId), [event.id, result.id]);
    session.sendUserMessage('继续');
    await session.activePromise;
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[1].slice(1).map((message) => message.content), [
      '消息1', '聊天事件', '工具结果', reloaded.entries.at(-1).content[0].text, '继续',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('默认每次工具调用都需要批准，拒绝不执行且模型收到拒绝结果', async () => {
  const root = tempRoot();
  try {
    const executed = [];
    let round = 0;
    const seen = [];
    const llmCall = async ({ messages }) => {
      seen.push(messages);
      round += 1;
      if (round === 1) {
        return {
          content: '',
          reasoning: '',
          toolCalls: [
            { id: 'call-reject', name: 'mc_stop_lua', arguments: '{"id":"missing"}' },
            { id: 'call-approve', name: 'wait', arguments: '{"waitMs":10}' },
          ],
        };
      }
      const results = messages.filter((message) => message.role === 'tool');
      assert.equal(results.length, 2);
      assert.match(results[0].content, /rejected/);
      assert.match(results[1].content, /已执行/);
      return { content: '按批准结果处理', reasoning: '', toolCalls: [] };
    };
    const tools = {
      async execute(name, args) {
        executed.push({ name, args });
        return { content: [{ type: 'text', text: '已执行' }] };
      },
    };
    const { session, log } = makeSession({ root, llmCall, tools });
    assert.equal('autoAllowToolCalls' in session.snapshot(), false);
    assert.equal(session.snapshot().approval, null);
    session.sendUserMessage('执行两个工具');
    await waitFor(() => session.pendingApproval?.callId === 'call-reject');
    assert.equal(session.status, 'waiting_user');
    assert.deepEqual(session.snapshot().approval, {
      callId: 'call-reject',
      name: 'mc_stop_lua',
      arguments: { id: 'missing' },
      createdAt: session.pendingApproval.createdAt,
    });
    assert.equal(executed.length, 0);
    assert.throws(() => session.approveToolCall('wrong-id'), /不匹配/);
    session.rejectToolCall('call-reject');
    await waitFor(() => session.pendingApproval?.callId === 'call-approve');
    assert.equal(executed.length, 0);
    session.approveToolCall('call-approve');
    await session.activePromise;
    assert.deepEqual(executed, [{ name: 'wait', args: { waitMs: 10 } }]);
    assert.equal(session.status, 'idle');
    const results = log.entries.filter((entry) => entry.type === 'tool_result');
    assert.deepEqual(results.map((entry) => [entry.callId, entry.status]), [
      ['call-reject', 'rejected'],
      ['call-approve', 'ok'],
    ]);
    assert.match(results[0].content[0].text, /not executed/);
    assert.equal(seen.length, 2);
    assert.equal(log.entries.some((entry) => entry.type === 'assistant_message' && entry.content[0]?.text === '按批准结果处理'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('等待批准时停止会取消工具调用且不执行，可继续对话', async () => {
  const root = tempRoot();
  try {
    let executions = 0;
    let calls = 0;
    const seen = [];
    const llmCall = async ({ messages }) => {
      calls += 1;
      seen.push(messages);
      if (calls === 1) {
        return {
          content: '',
          reasoning: '',
          toolCalls: [{ id: 'call-stop', name: 'wait', arguments: '{"waitMs":10}' }],
        };
      }
      const result = messages.find((message) => message.role === 'tool');
      assert.equal(result.tool_call_id, 'call-stop');
      assert.match(result.content, /stopped|not executed|interrupted/i);
      return { content: '继续完成', reasoning: '', toolCalls: [] };
    };
    const tools = {
      async execute() {
        executions += 1;
        return { content: [] };
      },
    };
    const { session, log } = makeSession({ root, llmCall, tools });
    session.sendUserMessage('开始');
    await waitFor(() => session.pendingApproval?.callId === 'call-stop');
    await session.stop();
    assert.equal(executions, 0);
    assert.equal(session.status, 'idle');
    assert.equal(session.pendingApproval, undefined);
    const result = log.entries.find((entry) => entry.type === 'tool_result' && entry.callId === 'call-stop');
    assert.equal(result.status, 'cancelled');
    assert.match(result.content[0].text, /user stopped|not executed/);
    const stopped = log.entries.filter((entry) => entry.type === 'run_finished').at(-1);
    assert.equal(stopped.status, 'stopped');
    assert.match(log.entries.at(-1).content[0].text, /pending tool approvals/);

    session.sendUserMessage('继续');
    await session.activePromise;
    assert.equal(calls, 2);
    assert.equal(executions, 0);
    assert.equal(log.entries.some((entry) => entry.type === 'assistant_message' && entry.content[0]?.text === '继续完成'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
