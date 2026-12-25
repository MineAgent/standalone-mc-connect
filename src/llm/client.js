// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

/**
 * LLM 错误：带可读说明，界面上直接显示。
 */
export class LlmError extends Error {
  /**
   * @param {string} message 说明。
   * @param {{ status?: number, providerMessage?: string, cause?: unknown, retryable?: boolean, retryAfterMs?: number }} [info] 附加信息。
   */
  constructor(message, info = {}) {
    super(message, { cause: info.cause });
    this.name = 'LlmError';
    this.status = info.status;
    this.providerMessage = info.providerMessage;
    this.retryable = info.retryable ?? ([408, 429].includes(info.status) || (info.status >= 500 && info.status < 600));
    this.retryAfterMs = info.retryAfterMs;
  }
}

function retryAfterMs(value) {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function readFailure(error, signal) {
  if (signal?.aborted) return signal.reason ?? error;
  if (error instanceof SyntaxError || error?.name === 'AbortError') return error;
  return new LlmError(`读取模型响应失败：${error?.message ?? error}`, { cause: error, retryable: true });
}

/**
 * 把用户填写的接口地址变成本次调用的 Chat Completions URL。
 * @param {string} baseUrl 接口地址。
 * @returns {string} URL。
 */
export function chatCompletionsUrl(baseUrl) {
  const trimmed = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  return `${trimmed}/chat/completions`;
}

/**
 * 把工具定义转换成 Chat Completions 的 tools 数组。
 * @param {object[]} definitions 工具定义。
 * @returns {object[]} tools。
 */
export function toOpenAiTools(definitions) {
  return definitions.map((definition) => {
    // 会话上下文里的工具是定义对象；也允许调用方已经传成 OpenAI tools 形状。
    if (definition?.type === 'function' && definition.function !== null && typeof definition.function === 'object') {
      return {
        type: 'function',
        function: {
          name: definition.function.name,
          description: definition.function.description,
          parameters: definition.function.parameters,
        },
      };
    }
    return {
      type: 'function',
      function: {
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      },
    };
  });
}

/**
 * 从非流式 message 中读取文本。
 * @param {unknown} content 模型消息内容。
 * @returns {string} 文本。
 */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

/**
 * 从错误响应正文里提取可读句子。
 * @param {string} body 原始正文。
 * @returns {string} 说明。
 */
function providerErrorText(body) {
  const trimmed = body.trim();
  if (trimmed.length === 0) return '';
  try {
    const parsed = JSON.parse(trimmed);
    const message = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
    if (typeof message === 'string') return message;
    if (message !== undefined) return JSON.stringify(message);
  } catch {
    // 有些代理直接返回纯文本。
  }
  return trimmed.slice(0, 2_000);
}

/**
 * 读取 SSE 帧。
 * @param {Response} response fetch 响应。
 * @param {AbortSignal | undefined} signal 取消信号。
 * @param {(data: string, tail?: boolean) => void} onData 每个 data 事件，尾帧可能因断流而不完整。
 * @returns {Promise<void>} 读取完成。
 */
async function readSse(response, signal, onData) {
  if (response.body === null) throw new LlmError('模型响应没有正文');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let done = false;
  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    while (!done) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('已取消', 'AbortError');
      const { value, done: eof } = await reader.read().catch((error) => { throw readFailure(error, signal); });
      done = eof;
      if (value !== undefined) buffer += decoder.decode(value, { stream: !eof });
      // 一次网络读取里可能同时到达多帧。每轮都必须从剩余 buffer 取帧，
      // 不能用第一次的完整字符串切片，否则第二帧会从旧前缀里被截错。
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const dataLines = [];
        for (const line of frame.split('\n')) {
          if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length > 0) onData(dataLines.join('\n'));
        boundary = buffer.indexOf('\n\n');
      }
    }
    const tail = buffer.trim();
    if (tail.length > 0) {
      const dataLines = tail.split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length > 0) onData(dataLines.join('\n'), true);
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

/**
 * 流式调用 OpenAI 兼容的 Chat Completions。
 * 回调只用于前端显示；真正提交会话要在完整响应成功后由 Agent 做。
 * @param {object} options 调用参数。
 * @param {{baseUrl: string, model: string, apiKey: string, reasoningEffort?: string}} options.settings 模型配置。
 * @param {object[]} options.messages 消息。
 * @param {object[]} options.tools 工具定义。
 * @param {AbortSignal} [options.signal] 取消。
 * @param {(text: string) => void} [options.onText] 文本增量。
 * @param {(text: string) => void} [options.onReasoning] 思考增量。
 * @param {typeof fetch} [options.fetchImpl] 测试用 fetch。
 * @returns {Promise<{content: string, reasoning: string, toolCalls: {id: string, name: string, arguments: string}[], finishReason: string | undefined, usage: object | undefined}>} 完整结果。
 */
export async function streamChat({
  settings,
  messages,
  tools,
  signal,
  onText,
  onReasoning,
  fetchImpl = fetch,
}) {
  if (typeof settings?.apiKey !== 'string' || settings.apiKey.length === 0) {
    throw new LlmError('还没有配置 API Key');
  }
  if (typeof settings?.baseUrl !== 'string' || settings.baseUrl.length === 0) {
    throw new LlmError('还没有配置模型接口地址');
  }
  if (typeof settings?.model !== 'string' || settings.model.length === 0) {
    throw new LlmError('还没有配置模型');
  }
  const reasoningEffort = typeof settings.reasoningEffort === 'string' && settings.reasoningEffort.length > 0
    ? settings.reasoningEffort
    : undefined;

  let response;
  try {
    response = await fetchImpl(chatCompletionsUrl(settings.baseUrl), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${settings.apiKey}`,
        'content-type': 'application/json',
        accept: 'text/event-stream, application/json',
      },
      body: JSON.stringify({
        model: settings.model,
        messages,
        tools: toOpenAiTools(tools),
        stream: true,
        stream_options: { include_usage: true },
        ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
      }),
      signal,
    });
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw signal?.reason ?? error;
    throw new LlmError(
      `请求模型接口失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error, retryable: true },
    );
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const detail = providerErrorText(body);
    const hint = response.status === 401
      ? 'API Key 无效或没有权限'
      : response.status === 429
        ? '请求过于频繁或额度不足'
        : response.status === 404
          ? '接口地址或模型不存在'
          : '模型接口返回错误';
    throw new LlmError(
      `${hint}（HTTP ${response.status}）${detail ? `：${detail}` : ''}`,
      { status: response.status, providerMessage: detail, retryAfterMs: retryAfterMs(response.headers.get('retry-after')) },
    );
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
    const parsed = await response.json().catch((error) => { throw readFailure(error, signal); });
    const message = parsed?.choices?.[0]?.message;
    if (message === undefined) {
      throw new LlmError(`模型响应没有 message：${JSON.stringify(parsed).slice(0, 500)}`);
    }
    const content = contentText(message.content);
    const reasoning = contentText(message.reasoning_content);
    if (content.length > 0) onText?.(content);
    if (reasoning.length > 0) onReasoning?.(reasoning);
    return {
      content,
      reasoning,
      toolCalls: Array.isArray(message.tool_calls)
        ? message.tool_calls.map((call, index) => ({
          id: typeof call?.id === 'string' && call.id.length > 0 ? call.id : `call-${index}`,
          name: call?.function?.name ?? '',
          arguments: typeof call?.function?.arguments === 'string'
            ? call.function.arguments
            : JSON.stringify(call?.function?.arguments ?? {}),
        }))
        : [],
      finishReason: parsed?.choices?.[0]?.finish_reason,
      usage: parsed?.usage,
    };
  }

  let content = '';
  let reasoning = '';
  const calls = new Map();
  let finishReason;
  let usage;
  let sawDone = false;

  await readSse(response, signal, (data, tail = false) => {
    if (sawDone) return;
    if (data === '[DONE]') {
      sawDone = true;
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw new LlmError(`模型流返回了无法解析的数据：${data.slice(0, 300)}`, { retryable: tail });
    }
    if (parsed?.error !== undefined) {
      const message = parsed.error?.message ?? parsed.error;
      throw new LlmError(`模型流返回错误：${typeof message === 'string' ? message : JSON.stringify(message)}`, {
        status: Number(parsed.error?.status ?? parsed.error?.code) || undefined,
      });
    }
    if (parsed?.usage !== undefined) usage = parsed.usage;
    const choice = parsed?.choices?.[0];
    if (choice === undefined) return;
    if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    const text = contentText(delta.content);
    if (text.length > 0) {
      content += text;
      onText?.(text);
    }
    const thinking = contentText(delta.reasoning_content);
    if (thinking.length > 0) {
      reasoning += thinking;
      onReasoning?.(thinking);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const part of delta.tool_calls) {
        const index = Number.isInteger(part?.index) ? part.index : calls.size;
        let accumulated = calls.get(index);
        if (accumulated === undefined) {
          accumulated = { id: '', name: '', arguments: '' };
          calls.set(index, accumulated);
        }
        if (typeof part?.id === 'string' && part.id.length > 0) accumulated.id = part.id;
        if (typeof part?.function?.name === 'string') accumulated.name += part.function.name;
        if (typeof part?.function?.arguments === 'string') {
          accumulated.arguments += part.function.arguments;
        }
      }
    }
  });

  if (signal?.aborted) throw signal.reason ?? new DOMException('已取消', 'AbortError');

  if (!sawDone && !finishReason) {
    throw new LlmError('模型响应流提前断开，未收到结束标记。', { retryable: true });
  }
  const toolCalls = [...calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, call]) => ({
      id: call.id.length > 0 ? call.id : `call-${index}`,
      name: call.name,
      arguments: call.arguments,
    }));
  return { content, reasoning, toolCalls, finishReason, usage };
}

/**
 * 测试连接：发一条很小的非流式请求。
 * @param {{baseUrl: string, model: string, apiKey: string}} settings 配置。
 * @param {typeof fetch} [fetchImpl] 测试用 fetch。
 * @returns {Promise<{ok: true}>} 结果。
 */
export async function testConnection(settings, fetchImpl = fetch) {
  if (typeof settings.apiKey !== 'string' || settings.apiKey.length === 0) {
    throw new LlmError('还没有配置 API Key');
  }
  const reasoningEffort = typeof settings.reasoningEffort === 'string' && settings.reasoningEffort.length > 0
    ? settings.reasoningEffort
    : undefined;
  let response;
  try {
    response = await fetchImpl(chatCompletionsUrl(settings.baseUrl), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${settings.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: settings.model,
        messages: [{ role: 'user', content: 'ping' }],
        stream: false,
        ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
      }),
    });
  } catch (error) {
    throw new LlmError(`连接模型接口失败：${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new LlmError(
      `连接失败（HTTP ${response.status}）${providerErrorText(body) ? `：${providerErrorText(body)}` : ''}`,
      { status: response.status },
    );
  }
  return { ok: true };
}
