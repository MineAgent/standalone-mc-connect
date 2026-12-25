import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionLog, loadSessionLogs } from '../src/sessions/log.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'mineagent-mc-log-test-'));
}

const TOOLS = [{ name: 'wait', description: '等待', parameters: { type: 'object' } }];
const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.from([0, 0, 0, 2, 0, 0, 0, 3]),
]);

test('会话头保存完整系统 prompt、工具快照和图片策略', () => {
  const root = tempDir();
  try {
    const log = SessionLog.create(root, {
      systemPrompt: 'SYS-PROMPT',
      tools: TOOLS,
      imagePolicy: true,
      title: '测试',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const header = JSON.parse(readFileSync(log.file, 'utf8').split('\n')[0]);
    assert.equal(header.type, 'session');
    assert.equal(header.systemPrompt, 'SYS-PROMPT');
    assert.deepEqual(header.tools, TOOLS);
    assert.equal(header.imagePolicy, true);
    assert.equal(header.createdAt, '2026-01-01T00:00:00.000Z');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('用户消息、助手消息、工具参数和结果都有序号与时间，并按追加顺序持久化', () => {
  const root = tempDir();
  try {
    const log = SessionLog.create(root, { systemPrompt: 'S', tools: TOOLS });
    const user = log.appendUserMessage('你好');
    const assistant = log.append({
      type: 'assistant_message',
      id: 'a1',
      content: [{ type: 'text', text: '调用工具' }],
      tool_calls: [{ id: 'c1', name: 'wait', arguments: '{"waitMs":10}' }],
      model: 'fake',
    });
    const result = log.append({
      type: 'tool_result',
      callId: 'c1',
      name: 'wait',
      status: 'ok',
      content: [{ type: 'text', text: '完成' }],
    });
    assert.equal(user.at !== undefined, true);
    assert.equal(assistant.at !== undefined, true);
    assert.equal(result.at !== undefined, true);
    assert.deepEqual([user.seq, assistant.seq, result.seq], [2, 3, 4]);

    const raw = readFileSync(log.file, 'utf8');
    const rows = raw.trim().split('\n').map((line) => JSON.parse(line));
    const assistantRow = rows.find((row) => row.type === 'assistant_message');
    const resultRow = rows.find((row) => row.type === 'tool_result');
    assert.deepEqual(assistantRow.tool_calls[0], {
      id: 'c1',
      name: 'wait',
      arguments: '{"waitMs":10}',
    });
    assert.equal(resultRow.callId, 'c1');
    assert.equal(resultRow.content[0].text, '完成');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('重命名和用户首条消息都只追加，不重写旧记录', () => {
  const root = tempDir();
  try {
    const log = SessionLog.create(root, { systemPrompt: 'S', tools: TOOLS });
    const before = readFileSync(log.file, 'utf8');
    log.appendUserMessage('请观察周围的村庄');
    assert.equal(log.title, '请观察周围的村庄');
    log.rename('我的新标题');
    const after = readFileSync(log.file, 'utf8');
    assert.ok(after.startsWith(before));
    assert.equal(log.title, '我的新标题');
    const rows = after.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows.filter((row) => row.type === 'session_renamed').length, 2);
    const again = SessionLog.load(log.dir);
    assert.equal(again.title, '我的新标题');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('图片以稳定引用写进内容块，二进制在会话目录中', () => {
  const root = tempDir();
  try {
    const log = SessionLog.create(root, { systemPrompt: 'S', tools: TOOLS, imagePolicy: true });
    const ref = log.saveImage(PNG, 'image/png');
    assert.equal(ref.type, 'image');
    assert.match(ref.assetId, /\.png$/);
    assert.equal(ref.width, 2);
    assert.equal(ref.height, 3);
    const read = log.readImage(ref.assetId);
    assert.deepEqual(read.data, PNG);
    assert.equal(read.mimeType, 'image/png');
    assert.equal(log.readImage('../session.jsonl'), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('加载时给缺失结果的工具调用补结果未知，不删除已有记录', () => {
  const root = tempDir();
  try {
    const log = SessionLog.create(root, { systemPrompt: 'S', tools: TOOLS });
    log.append({
      type: 'assistant_message',
      id: 'a',
      content: [],
      tool_calls: [{ id: 'missing', name: 'mc_request', arguments: '{"endpoint":"/"}' }],
    });
    const loaded = SessionLog.load(log.dir);
    assert.equal(loaded.repaired, 1);
    const result = loaded.entries.find((entry) => entry.type === 'tool_result' && entry.callId === 'missing');
    assert.equal(result.status, 'unknown');
    assert.match(result.content[0].text, /unknown whether this action was executed/);
    assert.equal(loaded.entries[0].type, 'assistant_message');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('加载时标记未结束的运行，坏尾行不破坏之前的记录', () => {
  const root = tempDir();
  try {
    const log = SessionLog.create(root, { systemPrompt: 'S', tools: TOOLS });
    log.appendUserMessage('hi');
    log.append({ type: 'run_started', runId: 'r1' });
    // 模拟进程在写最后一行时崩溃。
    writeFileSync(log.file, `${readFileSync(log.file, 'utf8')}{"type":"run_finished"`, { flag: 'a' });
    const loaded = SessionLog.load(log.dir);
    const interrupted = loaded.entries.find((entry) => entry.type === 'run_event' && entry.event === 'interrupted');
    assert.equal(interrupted.runId, 'r1');
    const finished = loaded.entries.find((entry) => entry.type === 'run_finished' && entry.runId === 'r1');
    assert.equal(finished.status, 'interrupted');
    // 之后可以继续追加有效记录。
    loaded.append({ type: 'run_started', runId: 'r2' });
    const reread = SessionLog.load(loaded.dir);
    assert.ok(reread.entries.some((entry) => entry.runId === 'r2'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('从目录加载多个会话并保留失败文件', () => {
  const root = tempDir();
  try {
    const a = SessionLog.create(root, { systemPrompt: 'A', tools: TOOLS });
    const b = SessionLog.create(root, { systemPrompt: 'B', tools: TOOLS });
    const broken = join(root, 'broken');
    // 一个坏会话目录不应影响其它会话。
    mkdirSync(broken);
    writeFileSync(join(broken, 'session.jsonl'), 'not json\n');
    const { logs, errors } = loadSessionLogs(root);
    assert.deepEqual(logs.map((log) => log.id).sort(), [a.id, b.id].sort());
    assert.equal(errors.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('重启后未结束的后台任务和订阅补一条丢失说明，且不重复补记', () => {
  const root = tempDir();
  try {
    const log = SessionLog.create(root, { systemPrompt: 'S', tools: TOOLS });
    log.append({
      type: 'tool_result',
      callId: 'c1',
      name: 'mc_request',
      status: 'ok',
      content: [{ type: 'text', text: '已提交' }],
      meta: { async: true, jobId: 'job-1', tool: 'mc_request' },
    });
    log.append({
      type: 'tool_result',
      callId: 'c2',
      name: 'subscribe_mc_event',
      status: 'ok',
      content: [{ type: 'text', text: '订阅成功' }],
      meta: { action: 'start', status: 'subscribed', subscription_id: 'sub-1' },
    });
    const loaded = SessionLog.load(log.dir);
    const notice = loaded.entries.find(
      (entry) => entry.type === 'context_message' && entry.source?.event === 'restarted',
    );
    assert.ok(notice);
    assert.match(notice.content[0].text, /job-1/);
    assert.match(notice.content[0].text, /sub-1/);
    assert.match(notice.content[0].text, /They will not be restored or produce further results/);
    assert.doesNotMatch(notice.content[0].text, /[\u3400-\u9fff]/);
    const again = SessionLog.load(log.dir);
    assert.equal(
      again.entries.filter(
        (entry) => entry.type === 'context_message' && entry.source?.event === 'restarted',
      ).length,
      1,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('已经正常停止或正常收到完成结果的任务不算重启丢失', () => {
  const root = tempDir();
  try {
    const log = SessionLog.create(root, { systemPrompt: 'S', tools: TOOLS });
    log.append({
      type: 'tool_result',
      callId: 'c1',
      name: 'mc_request',
      status: 'ok',
      content: [{ type: 'text', text: '已提交' }],
      meta: { async: true, jobId: 'job-1', tool: 'mc_request' },
    });
    log.append({
      type: 'tool_result',
      callId: 'c2',
      name: 'subscribe_mc_event',
      status: 'ok',
      content: [{ type: 'text', text: '订阅成功' }],
      meta: { action: 'start', status: 'subscribed', subscription_id: 'sub-1' },
    });
    log.appendContext({ kind: 'job', tool: 'mc_request', jobId: 'job-1' }, [{ type: 'text', text: '完成' }]);
    log.appendContext({ kind: 'runtime', event: 'stopped' }, [{ type: 'text', text: '已停止' }]);
    const loaded = SessionLog.load(log.dir);
    assert.equal(
      loaded.entries.some(
        (entry) => entry.type === 'context_message' && entry.source?.event === 'restarted',
      ),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('重启时把未提交的 pending_input 按顺序补成正式消息，已提交或已丢弃的不重复补', () => {
  const root = tempDir();
  try {
    const log = SessionLog.create(root, { systemPrompt: 'S', tools: TOOLS });
    log.appendUserMessage('消息1');
    const pendingA = log.appendPendingUserMessage('消息2');
    const pendingB = log.appendPendingContext({ kind: 'mc-event' }, [{ type: 'text', text: '事件上下文' }]);
    const pendingCommitted = log.appendPendingUserMessage('已经提交');
    log.appendUserMessage('已经提交', { pendingId: pendingCommitted.id });
    const pendingDiscarded = log.appendPendingUserMessage('已经丢弃');
    log.appendPendingDiscarded([pendingDiscarded.id], '用户停止');

    const loaded = SessionLog.load(log.dir);
    assert.equal(loaded.repaired, 2);
    const recoveredUser = loaded.entries.find((entry) => entry.type === 'user_message' && entry.pendingId === pendingA.id);
    const recoveredContext = loaded.entries.find((entry) => entry.type === 'context_message' && entry.pendingId === pendingB.id);
    assert.equal(recoveredUser.content[0].text, '消息2');
    assert.equal(recoveredContext.content[0].text, '事件上下文');
    assert.ok(loaded.entries.indexOf(recoveredUser) < loaded.entries.indexOf(recoveredContext));
    assert.equal(loaded.entries.filter((entry) => entry.pendingId === pendingCommitted.id).length, 1);
    assert.equal(loaded.entries.some((entry) => entry.pendingId === pendingDiscarded.id), false);
    assert.equal(loaded.entries.some((entry) => entry.type === 'user_message' && entry.content[0]?.text === '已经丢弃'), false);

    const reloaded = SessionLog.load(log.dir);
    assert.equal(reloaded.repaired, 0);
    assert.equal(reloaded.entries.filter((entry) => entry.pendingId === pendingA.id).length, 1);
    assert.equal(reloaded.entries.filter((entry) => entry.pendingId === pendingB.id).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
