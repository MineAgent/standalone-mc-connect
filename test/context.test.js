import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionLog } from '../src/sessions/log.js';
import { buildModelContext } from '../src/agent/context.js';

const TOOLS = [{
  name: 'image_tool',
  description: '图片工具',
  parameters: { type: 'object', properties: {} },
}];
const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.from([0, 0, 0, 2, 0, 0, 0, 3]),
]);

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mineagent-mc-context-test-'));
  const log = SessionLog.create(root, { systemPrompt: 'SYS', tools: TOOLS, imagePolicy: true });
  return { root, log };
}

test('built-in missing-result and image-only model messages are English', () => {
  const { root, log } = setup();
  try {
    log.append({
      type: 'assistant_message', content: [],
      tool_calls: [
        { id: 'missing', name: 'image_tool', arguments: '{}' },
        { id: 'image', name: 'image_tool', arguments: '{}' },
      ],
    });
    log.append({
      type: 'tool_result', callId: 'image', name: 'image_tool', status: 'ok',
      content: [log.saveImage(PNG, 'image/png')],
    });
    const { messages } = buildModelContext(log, { imagesEnabled: true });
    assert.equal(messages[2].content, 'Tool result missing: the service was interrupted before it returned.');
    assert.equal(messages[4].content[0].text, '(The tool returned an image.)');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('上下文只从日志构造，并包含工具调用、结果和图片引用', () => {
  const { root, log } = setup();
  try {
    log.appendUserMessage('看图');
    log.append({
      type: 'assistant_message',
      id: 'a1',
      content: [{ type: 'text', text: '我调用工具' }],
      tool_calls: [{ id: 'c1', name: 'image_tool', arguments: '{"x":1}' }],
      model: 'fake',
    });
    const image = log.saveImage(PNG, 'image/png');
    log.append({
      type: 'tool_result',
      callId: 'c1',
      name: 'image_tool',
      status: 'ok',
      content: [{ type: 'text', text: '结果是图片' }, image],
    });
    log.appendContext({ kind: 'mc-event' }, [{ type: 'text', text: '后来发生的事件' }]);
    const { messages, tools } = buildModelContext(log, { imagesEnabled: true });
    assert.equal(messages[0].role, 'system');
    assert.equal(messages[0].content, 'SYS');
    assert.equal(tools[0].function.name, 'image_tool');
    assert.deepEqual(messages.slice(1).map((message) => message.role), [
      'user',
      'assistant',
      'tool',
      'user',
      'user',
    ]);
    assert.equal(messages[2].tool_calls[0].id, 'c1');
    assert.equal(messages[2].tool_calls[0].function.arguments, '{"x":1}');
    assert.equal(messages[3].tool_call_id, 'c1');
    assert.equal(messages[4].content[1].type, 'image_url');
    assert.match(messages[4].content[1].image_url.url, /^data:image\/png;base64,/);
    assert.equal(messages[5].content, '后来发生的事件');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('禁用图片时仍保留文本，但不再把图片送入模型', () => {
  const { root, log } = setup();
  try {
    log.appendUserMessage('看图');
    log.append({
      type: 'assistant_message',
      id: 'a1',
      content: [],
      tool_calls: [{ id: 'c1', name: 'image_tool', arguments: '{}' }],
    });
    const image = log.saveImage(PNG, 'image/png');
    log.append({
      type: 'tool_result',
      callId: 'c1',
      name: 'image_tool',
      status: 'ok',
      content: [{ type: 'text', text: '说明' }, image],
    });
    const { messages } = buildModelContext(log, { imagesEnabled: false });
    assert.equal(messages.length, 4);
    assert.equal(messages[2].content, null);
    assert.equal(messages[3].content, '说明');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('历史追加后旧前缀逐字节保持，且旧图片没有被移除或改写', () => {
  const { root, log } = setup();
  try {
    log.appendUserMessage('一');
    log.append({
      type: 'assistant_message',
      id: 'a1',
      content: [],
      tool_calls: [{ id: 'c1', name: 'image_tool', arguments: '{}' }],
    });
    const image = log.saveImage(PNG, 'image/png');
    log.append({
      type: 'tool_result',
      callId: 'c1',
      name: 'image_tool',
      status: 'ok',
      content: [{ type: 'text', text: '图片' }, image],
    });
    const first = buildModelContext(log, { imagesEnabled: true });
    log.append({
      type: 'assistant_message',
      id: 'a2',
      content: [{ type: 'text', text: '完成' }],
      tool_calls: [],
      model: 'fake',
    });
    log.appendContext({ kind: 'job' }, [{ type: 'text', text: '后台完成' }]);
    const second = buildModelContext(log, { imagesEnabled: true });
    assert.equal(
      JSON.stringify(second.messages.slice(0, first.messages.length)),
      JSON.stringify(first.messages),
    );
    // 旧图片仍在原来的位置，没有被删除或换成一个较新的窗口。
    const imageParts = second.messages.flatMap((message) =>
      Array.isArray(message.content) ? message.content.filter((part) => part.type === 'image_url') : []);
    assert.equal(imageParts.length, 1);
    assert.equal(imageParts[0].image_url.url, first.messages[4].content[1].image_url.url);
    assert.equal(second.messages[1].content, '一');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('工具结果迟到时，中间插入的上下文消息不会破坏工具调用/结果相邻结构', () => {
  const { root, log } = setup();
  try {
    log.appendUserMessage('等结果');
    log.append({
      type: 'assistant_message',
      id: 'a1',
      content: [],
      tool_calls: [{ id: 'c1', name: 'image_tool', arguments: '{}' }],
    });
    log.appendContext({ kind: 'mc-event' }, [{ type: 'text', text: '事件在工具返回前到达' }]);
    log.append({
      type: 'tool_result',
      callId: 'c1',
      name: 'image_tool',
      status: 'ok',
      content: [{ type: 'text', text: '结果' }],
    });
    const { messages } = buildModelContext(log, { imagesEnabled: false });
    assert.deepEqual(messages.slice(1).map((message) => message.role), [
      'user',
      'assistant',
      'tool',
      'user',
    ]);
    assert.equal(messages[3].tool_call_id, 'c1');
    assert.equal(messages[4].content, '事件在工具返回前到达');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('只把同模型的思考字段送回请求，切换模型后旧思考不会作为私有字段干扰新提供方', () => {
  const { root, log } = setup();
  try {
    log.appendUserMessage('开始');
    log.append({
      type: 'assistant_message',
      id: 'a1',
      content: [],
      tool_calls: [{ id: 'c1', name: 'image_tool', arguments: '{}' }],
      model: 'model-a',
      reasoning: '旧模型的思考',
    });
    log.append({
      type: 'tool_result',
      callId: 'c1',
      name: 'image_tool',
      status: 'ok',
      content: [{ type: 'text', text: '结果' }],
    });
    const sameModel = buildModelContext(log, { imagesEnabled: false, currentModel: 'model-a' });
    assert.equal(sameModel.messages[2].reasoning_content, '旧模型的思考');
    const otherModel = buildModelContext(log, { imagesEnabled: false, currentModel: 'model-b' });
    assert.equal('reasoning_content' in otherModel.messages[2], false);
    assert.equal(otherModel.messages[2].tool_calls[0].function.name, 'image_tool');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('没有工具调用的助手消息也要带回同模型的思考字段', () => {
  const { root, log } = setup();
  try {
    log.appendUserMessage('开始');
    log.append({
      type: 'assistant_message',
      id: 'a1',
      content: [{ type: 'text', text: '这是最终回答' }],
      tool_calls: [],
      model: 'model-a',
      reasoning: '这段思考也要在下一轮带回',
    });
    log.appendContext({ kind: 'mc-event' }, [{ type: 'text', text: '后来到达的消息' }]);
    const sameModel = buildModelContext(log, { imagesEnabled: false, currentModel: 'model-a' });
    const assistant = sameModel.messages.find((message) => message.role === 'assistant');
    assert.equal(assistant.content, '这是最终回答');
    assert.equal(assistant.reasoning_content, '这段思考也要在下一轮带回');
    assert.equal('reasoning_content' in sameModel.messages[2], true);
    const otherModel = buildModelContext(log, { imagesEnabled: false, currentModel: 'model-b' });
    assert.equal('reasoning_content' in otherModel.messages[2], false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
