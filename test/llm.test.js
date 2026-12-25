import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  LlmError,
  chatCompletionsUrl,
  streamChat,
  toOpenAiTools,
  testConnection,
} from '../src/llm/client.js';

async function fakeLlm(handler) {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => handler(request, response, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('Chat Completions URL 规范化', () => {
  assert.equal(chatCompletionsUrl('https://api.example.com/v1/'), 'https://api.example.com/v1/chat/completions');
  assert.equal(chatCompletionsUrl('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1/chat/completions');
});

test('已经包装过的工具定义不会被二次包装成没有 name 的工具', () => {
  const raw = [{
    name: 'wait',
    description: '等待',
    parameters: { type: 'object', properties: {} },
  }];
  const wrapped = toOpenAiTools(raw);
  assert.equal(wrapped[0].type, 'function');
  assert.equal(wrapped[0].function.name, 'wait');
  const again = toOpenAiTools(wrapped);
  assert.equal(again[0].function.name, 'wait');
  assert.equal(again[0].function.description, '等待');
  assert.deepEqual(again[0].function.parameters, raw[0].parameters);
});

test('流式文本和分片工具调用能够完整组装', async () => {
  const requestBodies = [];
  const server = await fakeLlm((request, response, body) => {
    requestBodies.push({ url: request.url, headers: request.headers, body: JSON.parse(body) });
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const frames = [
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-a","type":"function","function":{"name":"mc_request","arguments":"{\\"endpoint\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"/aif/info\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"usage":{"prompt_tokens":10},"choices":[]}\n\n',
      'data: [DONE]\n\n',
    ];
    let index = 0;
    const timer = setInterval(() => {
      if (index >= frames.length) {
        clearInterval(timer);
        response.end();
        return;
      }
      const frame = frames[index++];
      // 刻意把一帧拆成两次写入，测试跨 chunk 解析。
      const cut = Math.max(1, Math.floor(frame.length / 2));
      response.write(frame.slice(0, cut));
      response.write(frame.slice(cut));
    }, 2);
  });
  try {
    const text = [];
    const result = await streamChat({
      settings: { baseUrl: server.baseUrl, apiKey: 'secret-key', model: 'fake' },
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{
        name: 'mc_request',
        description: '请求',
        parameters: { type: 'object', properties: {} },
      }],
      onText: (part) => text.push(part),
    });
    assert.equal(result.content, '你好');
    assert.deepEqual(text, ['你', '好']);
    assert.deepEqual(result.toolCalls, [{
      id: 'call-a',
      name: 'mc_request',
      arguments: '{"endpoint":"/aif/info"}',
    }]);
    assert.equal(result.finishReason, 'tool_calls');
    assert.deepEqual(result.usage, { prompt_tokens: 10 });
    assert.equal(requestBodies[0].url, '/v1/chat/completions');
    assert.equal(requestBodies[0].headers.authorization, 'Bearer secret-key');
    assert.equal(requestBodies[0].body.stream, true);
    assert.deepEqual(requestBodies[0].body.stream_options, { include_usage: true });
    assert.equal(requestBodies[0].body.tools[0].function.name, 'mc_request');
  } finally {
    await server.close();
  }
});

test('非流式 JSON 响应也能使用', async () => {
  const server = await fakeLlm((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      choices: [{
        message: { content: '直接回答', tool_calls: [] },
        finish_reason: 'stop',
      }],
    }));
  });
  try {
    const result = await streamChat({
      settings: { baseUrl: server.baseUrl, apiKey: 'k', model: 'm' },
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    assert.equal(result.content, '直接回答');
    assert.deepEqual(result.toolCalls, []);
  } finally {
    await server.close();
  }
});

test('同一次读取里到达多个 SSE 帧时不会被错误切片', async () => {
  const server = await fakeLlm((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end([
      'data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"第二段"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"第三段"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join(''));
  });
  try {
    const parts = [];
    const result = await streamChat({
      settings: { baseUrl: server.baseUrl, apiKey: 'k', model: 'm' },
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      onText: (text) => parts.push(text),
    });
    assert.equal(result.content, '第一段第二段第三段');
    assert.deepEqual(parts, ['第一段', '第二段', '第三段']);
    assert.equal(result.finishReason, 'stop');
  } finally {
    await server.close();
  }
});

test('配置 reasoningEffort 时发送 reasoning_effort，未配置时不发送该字段', async () => {
  const bodies = [];
  const server = await fakeLlm((_request, response, body) => {
    bodies.push(JSON.parse(body));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end([
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join(''));
  });
  try {
    await streamChat({
      settings: {
        baseUrl: server.baseUrl,
        apiKey: 'k',
        model: 'm',
        reasoningEffort: 'high',
      },
      messages: [],
      tools: [],
    });
    await streamChat({
      settings: { baseUrl: server.baseUrl, apiKey: 'k', model: 'm', reasoningEffort: '' },
      messages: [],
      tools: [],
    });
    assert.equal(bodies[0].reasoning_effort, 'high');
    assert.equal('reasoning_effort' in bodies[1], false);
    bodies.length = 0;
    await testConnection({
      baseUrl: server.baseUrl,
      apiKey: 'k',
      model: 'm',
      reasoningEffort: 'max',
    });
    assert.equal(bodies[0].reasoning_effort, 'max');
  } finally {
    await server.close();
  }
});

test('模型请求区分临时错误与不可重试错误，并解析 Retry-After', async () => {
  for (const status of [400, 401, 403, 404, 408, 429, 500, 502, 503, 504]) {
    await assert.rejects(streamChat({
      settings: { baseUrl: 'http://localhost', apiKey: 'k', model: 'm' }, messages: [], tools: [],
      fetchImpl: async () => new Response('error', { status, headers: { 'Retry-After': '12' } }),
    }), { status, retryable: [408, 429, 500, 502, 503, 504].includes(status), retryAfterMs: 12000 });
  }
});

test('HTTP 错误保留状态码和提供方说明；测试连接也报告错误', async () => {
  const server = await fakeLlm((_request, response) => {
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'invalid api key' } }));
  });
  try {
    const settings = { baseUrl: server.baseUrl, apiKey: 'bad', model: 'm' };
    await assert.rejects(
      streamChat({ settings, messages: [], tools: [] }),
      (error) => error instanceof LlmError
        && error.status === 401
        && /invalid api key/.test(error.message),
    );
    await assert.rejects(
      testConnection(settings),
      (error) => error instanceof LlmError && error.status === 401,
    );
  } finally {
    await server.close();
  }
});

test('模型流中的错误帧变为 LlmError，缺少 Key 时不发请求', async () => {
  const server = await fakeLlm((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"error":{"message":"stream broken"}}\n\n');
    response.end();
  });
  try {
    await assert.rejects(
      streamChat({
        settings: { baseUrl: server.baseUrl, apiKey: 'k', model: 'm' },
        messages: [],
        tools: [],
      }),
      /stream broken/,
    );
    await assert.rejects(
      streamChat({
        settings: { baseUrl: server.baseUrl, apiKey: '', model: 'm' },
        messages: [],
        tools: [],
        fetchImpl: async () => { throw new Error('不应请求'); },
      }),
      /API Key/,
    );
  } finally {
    await server.close();
  }
});
