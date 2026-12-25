// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

/**
 * 会话历史无法按模型要求构造时抛出的错误。
 */
export class ContextError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ContextError';
  }
}

/**
 * 把日志里的 content 块拼成文本。
 * @param {object[]} content 内容块。
 * @returns {string} 文本。
 */
function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * 取出日志里的图片引用。
 * @param {object[]} content 内容块。
 * @returns {object[]} 图片块。
 */
function imagesOf(content) {
  if (!Array.isArray(content)) return [];
  return content.filter((block) => block?.type === 'image' && typeof block.assetId === 'string');
}

/**
 * 把图片引用变成 OpenAI Chat Completions 的 image_url 内容块。
 * 每次都从会话目录里保存的原始字节确定地编码，不使用临时 URL。
 * @param {object} log 会话日志。
 * @param {object} block 图片引用。
 * @returns {{type: 'image_url', image_url: {url: string}}} 内容块。
 */
function imagePart(log, block) {
  const stored = log.readImage(block.assetId);
  if (stored === undefined) {
    throw new ContextError(`会话引用的图片不存在：${block.assetId}`);
  }
  return {
    type: 'image_url',
    image_url: {
      url: `data:${stored.mimeType};base64,${stored.data.toString('base64')}`,
    },
  };
}

/**
 * 把日志消息的 content 变成模型输入内容。
 * @param {object} log 日志。
 * @param {object[]} content 内容块。
 * @param {boolean} imagesEnabled 是否把图片送给模型。
 * @returns {string | object[]} 内容。
 */
function modelContent(log, content, imagesEnabled) {
  const text = textOf(content);
  const images = imagesEnabled ? imagesOf(content) : [];
  if (images.length === 0) return text;
  const parts = [];
  if (text.length > 0) parts.push({ type: 'text', text });
  for (const image of images) parts.push(imagePart(log, image));
  return parts;
}

/**
 * 仅把工具结果中的文本放进 tool 消息；图片另行作为紧随其后的用户视觉输入。
 * Chat Completions 的 tool 消息只放文本，这样不用依赖供应商扩展。
 * @param {object} log 日志。
 * @param {object} result tool_result 记录。
 * @param {boolean} imagesEnabled 模型是否接收图片。
 * @returns {{toolText: string, visualMessage: object | undefined}} 转换结果。
 */
function toolResultToModel(log, result, imagesEnabled) {
  const toolText = textOf(result.content);
  const images = imagesEnabled ? imagesOf(result.content) : [];
  if (images.length === 0) return { toolText, visualMessage: undefined };
  const parts = [];
  if (toolText.length > 0) parts.push({ type: 'text', text: toolText });
  else parts.push({ type: 'text', text: '(The tool returned an image.)' });
  for (const image of images) parts.push(imagePart(log, image));
  return {
    toolText,
    visualMessage: {
      role: 'user',
      content: parts,
    },
  };
}

/**
 * 按日志顺序构造模型消息。历史一旦进入日志就只追加；这里不会丢掉旧图片，
 * 不会改写旧消息、工具调用 id 或工具定义，以便提供方复用相同前缀的缓存。
 *
 * @param {object} log SessionLog。
 * @param {{imagesEnabled?: boolean, currentModel?: string}} [options] 选项。
 * @returns {{messages: object[], tools: object[]}} 模型请求内容。
 */
export function buildModelContext(log, options = {}) {
  const imagesEnabled = options.imagesEnabled === true;
  const messages = [{ role: 'system', content: log.header.systemPrompt }];
  const results = new Map();
  for (const entry of log.entries) {
    if (entry.type === 'tool_result' && typeof entry.callId === 'string') {
      results.set(entry.callId, entry);
    }
  }

  for (const entry of log.entries) {
    if (entry.type === 'user_message' || entry.type === 'context_message') {
      messages.push({
        role: 'user',
        content: modelContent(log, entry.content, imagesEnabled),
      });
      continue;
    }
    if (entry.type === 'assistant_message') {
      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      const assistant = {
        role: 'assistant',
        content: calls.length > 0 && textOf(entry.content).length === 0 ? null : textOf(entry.content),
      };
      if (calls.length > 0) {
        assistant.tool_calls = calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: typeof call.arguments === 'string'
              ? call.arguments
              : JSON.stringify(call.arguments ?? {}),
          },
        }));
      }
      if (
        typeof entry.reasoning === 'string'
        && entry.reasoning.length > 0
        && (options.currentModel === undefined || entry.model === options.currentModel)
      ) {
        // 思考模式下，部分提供方（如 DeepSeek）要求后续请求带回历史思考字段，
        // 包括没有工具调用、只有最终文本的助手消息；不能只在工具续接时携带。
        assistant.reasoning_content = entry.reasoning;
      }
      messages.push(assistant);
      for (const call of calls) {
        const result = results.get(call.id);
        if (result === undefined) {
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: 'Tool result missing: the service was interrupted before it returned.',
          });
          continue;
        }
        const converted = toolResultToModel(log, result, imagesEnabled);
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: converted.toolText,
        });
        if (converted.visualMessage !== undefined) messages.push(converted.visualMessage);
      }
    }
  }

  const tools = log.header.tools.map((definition) => ({
    type: 'function',
    function: {
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters,
    },
  }));
  return { messages, tools };
}
