// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent
//
// 移植自 dsh-mc-connect 的 Minecraft 直连桥（GPL-3.0-only）。

const TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

const STATUS_HINT = Object.freeze({
  400: '请求被拒',
  401: '未授权',
  403: '禁止访问',
  404: '路径不存在',
  405: '方法不允许',
  409: '客户端没在世界里',
  413: '请求体过大',
  429: '请求太频繁',
  500: '模组内部错误',
  503: '无法排队',
  504: '等客户端超时',
});

/** Minecraft 侧请求或校验错误，文本直接给模型看。 */
export class McError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'McError';
  }
}

/**
 * 一个绑定到游戏 HTTP 根地址的客户端。
 */
export class McClients {
  /**
   * @param {string} baseUrl 例如 http://127.0.0.1:3420。
   */
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  /**
   * 发请求，不把非 2xx 当传输错误。
   * @param {string} path 相对路径。
   * @param {{method?: string, body?: string, headers?: object, timeoutMs?: number, signal?: AbortSignal}} options 选项。
   * @returns {Promise<Response>} 响应。
   */
  async raw(path, options = {}) {
    const { method = 'GET', body, headers = {}, timeoutMs = TIMEOUT_MS, signal } = options;
    const url = this.baseUrl + path;
    const requestHeaders = {
      ...(body === undefined ? {} : { 'content-type': 'text/plain; charset=utf-8' }),
      ...headers,
    };
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (signal !== undefined) signals.push(signal);
    try {
      return await fetch(url, {
        method,
        ...(body === undefined ? {} : { body }),
        ...(Object.keys(requestHeaders).length === 0 ? {} : { headers: requestHeaders }),
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (signal?.aborted === true) throw error;
      if (error?.name === 'TimeoutError') {
        throw new McError(`等待 ${url} 超过 ${timeoutMs}ms 没有响应：命令可能还在游戏里继续执行，稍后可再查询游戏状态核对。`);
      }
      const cause = error?.cause?.code ?? error?.message ?? error;
      throw new McError(`连不上 ${url}：Minecraft 客户端没在运行，或 MGHttpdProvider 没加载。（${cause}）`, {
        cause: error,
      });
    }
  }
}

/**
 * 读取一次请求的原始响应；非 2xx 和超出上限都会抛给模型可读的错误。
 * @param {McClients} client 客户端。
 * @param {string} path 相对路径。
 * @param {object} [options] 同 McClients.raw，另有 maxBytes。
 * @returns {Promise<{response: Response, bytes: Buffer, contentType: string}>} 响应内容。
 */
export async function requestBytes(client, path, options = {}) {
  const { maxBytes, ...rawOptions } = options;
  const response = await client.raw(path, rawOptions);
  const declaredLength = Number(response.headers.get('content-length'));
  if (maxBytes !== undefined && Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new McError(`响应过大（${declaredLength} 字节，上限 ${maxBytes}）。`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (maxBytes !== undefined && bytes.length > maxBytes) {
    throw new McError(`响应过大（${bytes.length} 字节，上限 ${maxBytes}）。`);
  }
  const contentType = (response.headers.get('content-type') ?? '').trim();
  if (!response.ok) {
    const statusLine = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
    const hint = STATUS_HINT[response.status] ?? '';
    const detail = bytes.toString('utf8').trim();
    const lines = [`${statusLine}${hint ? ` ${hint}` : ''}`];
    if (contentType.length > 0) lines.push(`content-type: ${contentType}`);
    lines.push('', detail.length > 0 ? detail : '(空响应)');
    throw new McError(lines.join('\n'));
  }
  return { response, bytes, contentType };
}

/**
 * 读取一次请求的 UTF-8 文本响应。
 * @param {McClients} client 客户端。
 * @param {string} path 相对路径。
 * @param {object} [options] 同 McClients.raw，另有 maxBytes。
 * @returns {Promise<string>} 响应文本。
 */
export async function requestText(client, path, options = {}) {
  const { bytes } = await requestBytes(client, path, options);
  return bytes.toString('utf8');
}

/**
 * 解析请求头数组。
 * @param {unknown} lines 输入。
 * @returns {Record<string,string>} 头。
 */
export function parseHeaderLines(lines) {
  if (lines === undefined) return {};
  if (!Array.isArray(lines)) throw new McError('headers 必须是字符串数组，每项写成 "Name: value"。');
  const headers = {};
  for (const line of lines) {
    if (typeof line !== 'string') throw new McError('headers 的每一项都必须是字符串。');
    const index = line.indexOf(':');
    if (index <= 0) throw new McError(`headers 里的 ${JSON.stringify(line)} 不是 "Name: value" 形式。`);
    const name = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (name.length === 0) throw new McError(`headers 里的 ${JSON.stringify(line)} 缺少头名称。`);
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
      throw new McError(`headers 里的头名称 ${JSON.stringify(name)} 含有非法字符。`);
    }
    headers[name] = value;
  }
  return headers;
}

/**
 * 校验并归一化 mc_request 参数。
 * @param {object} args 参数。
 * @returns {{path:string, method:string, body:string|undefined, headers:object, responseType:string}} 归一化参数。
 */
export function prepareRequest(args) {
  const path = typeof args?.endpoint === 'string' ? args.endpoint.trim() : '';
  if (!path.startsWith('/')) {
    throw new McError('endpoint 必须以 / 开头（例如 "/aif/info"），不能写完整 URL 或主机名。');
  }
  if (path.includes('\0') || path.includes('\n') || path.includes('\r')) {
    throw new McError('endpoint 不能包含控制字符。');
  }
  const method = String(args?.method ?? 'GET').toUpperCase();
  if (!METHODS.includes(method)) {
    throw new McError(`method 必须是 ${METHODS.join('、')} 之一。`);
  }
  if (args?.body !== undefined && (method === 'GET' || method === 'HEAD')) {
    throw new McError(`${method} 请求不能带 body。`);
  }
  if (args?.body !== undefined && typeof args.body !== 'string') {
    throw new McError('body 必须是字符串。');
  }
  const headers = parseHeaderLines(args?.headers);
  const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type');
  if (args?.body !== undefined && !hasContentType) {
    headers['content-type'] = typeof args.contentType === 'string' && args.contentType.length > 0
      ? args.contentType
      : 'text/plain; charset=utf-8';
  }
  const responseType = args?.responseType ?? 'auto';
  if (!['auto', 'text', 'image', 'base64'].includes(responseType)) {
    throw new McError('responseType 必须是 auto、text、image 或 base64 之一。');
  }
  return { path, method, body: args?.body, headers, responseType };
}

/**
 * 读取一次通用请求的响应，图片交给调用方指定的保存函数。
 * @param {McClients} client 客户端。
 * @param {object} request 已归一化请求。
 * @param {AbortSignal} signal 取消。
 * @param {(bytes: Buffer, mimeType: string) => object} saveImage 图片保存函数。
 * @returns {Promise<{content: object[]}>} 工具内容块。
 */
export async function executeRequest(client, request, signal, saveImage) {
  const { response, bytes, contentType: type } = await requestBytes(client, request.path, {
    method: request.method,
    body: request.body,
    headers: request.headers,
    signal,
    maxBytes: MAX_RESPONSE_BYTES,
  });
  const statusLine = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
  const normalizedType = type.toLowerCase();
  const isImage = normalizedType.startsWith('image/');
  if (request.responseType === 'image' && !isImage) {
    throw new McError(`响应不是图片（content-type: ${type || '未提供'}）。`);
  }
  if (request.responseType === 'base64') {
    return { content: [{ type: 'text', text: bytes.toString('base64') }] };
  }
  if (request.responseType === 'image' || (request.responseType === 'auto' && isImage)) {
    const mediaType = type.split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const saved = saveImage(bytes, mediaType);
    return {
      content: [
        { type: 'text', text: `${statusLine}，${bytes.length} 字节${type ? `（${type}）` : ''}` },
        saved,
      ],
    };
  }
  const text = bytes.toString('utf8');
  return { content: [{ type: 'text', text: text.length > 0 ? text : `${statusLine}（空响应）` }] };
}
