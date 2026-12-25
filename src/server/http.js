// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { QuestionError } from '../agent/questions.js';
import { SessionError } from '../agent/session.js';

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const MAX_BODY_BYTES = 256 * 1024;
const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.jsonl', 'application/x-ndjson; charset=utf-8'],
]);

/**
 * 安全响应头。脚本只允许同源，CSS 允许内联样式属性。
 * @returns {Record<string,string>} 头。
 */
function securityHeaders() {
  return {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'content-security-policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  };
}

/**
 * 写 JSON 响应。
 * @param {import('node:http').ServerResponse} response 响应。
 * @param {number} status 状态码。
 * @param {unknown} value JSON 值。
 * @param {{headOnly?: boolean}} [options] 选项。
 */
function sendJson(response, status, value, options = {}) {
  if (response.headersSent) return;
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  response.writeHead(status, {
    ...securityHeaders(),
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
  });
  response.end(options.headOnly === true ? undefined : body);
}

/**
 * 写纯文本响应。
 * @param {import('node:http').ServerResponse} response 响应。
 * @param {number} status 状态码。
 * @param {string} body 文本。
 * @param {Record<string,string>} headers 额外头。
 */
function sendText(response, status, body, headers = {}) {
  if (response.headersSent) return;
  const buffer = Buffer.from(body, 'utf8');
  response.writeHead(status, {
    ...securityHeaders(),
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': buffer.length,
    ...headers,
  });
  response.end(buffer);
}

/**
 * 读取 JSON 请求体。
 * @param {import('node:http').IncomingMessage} request 请求。
 * @param {number} limit 上限。
 * @returns {Promise<object>} JSON 对象。
 */
function readJson(request, limit = MAX_BODY_BYTES) {
  return new Promise((resolveValue, reject) => {
    const type = String(request.headers['content-type'] ?? '').toLowerCase();
    if (!type.startsWith('application/json')) {
      reject(Object.assign(new Error('请求必须是 application/json'), { status: 415 }));
      return;
    }
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (size === 0) {
        reject(Object.assign(new Error('请求体不能为空'), { status: 400 }));
        return;
      }
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('JSON 必须是对象');
        }
        resolveValue(value);
      } catch (error) {
        reject(Object.assign(new Error(`请求 JSON 无效：${error.message}`), { status: 400 }));
      }
    });
    request.on('error', reject);
  });
}

/**
 * 给 SSE 连接发送一条默认 message 事件。
 * @param {import('node:http').ServerResponse} response 响应。
 * @param {object} value JSON 值。
 */
function writeSse(response, value) {
  if (response.writableEnded) return;
  response.write(`data: ${JSON.stringify(value)}\n\n`);
}

/**
 * 清理单条路径里的编码并拒绝越界文件。
 * @param {string} pathname URL 路径。
 * @returns {string | undefined} 相对文件，非法时 undefined。
 */
function staticPath(pathname) {
  if (!pathname.startsWith('/') || pathname.includes('\0')) return undefined;
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes('..')) return undefined;
  const relative = decoded === '/' ? '/index.html' : decoded;
  const absolute = resolve(WEB_ROOT, `.${relative}`);
  if (absolute !== WEB_ROOT && !absolute.startsWith(`${WEB_ROOT}${sep}`)) return undefined;
  return absolute;
}

/**
 * 创建 HTTP 服务器与所有 /api 路由。
 * @param {object} app 应用上下文。
 * @returns {import('node:http').Server} 服务器。
 */
export function createHttpServer(app) {
  const sseClients = new Set();
  app.sseClients = sseClients;

  /**
   * 路由入口。
   * @param {import('node:http').IncomingMessage} request 请求。
   * @param {import('node:http').ServerResponse} response 响应。
   * @returns {Promise<void>}
   */
  async function handle(request, response) {
    const port = app.port;
    const allowedHost = `${app.config.host}:${port}`;
    if (request.headers.host !== allowedHost) {
      sendText(response, 421, '只接受 127.0.0.1 上的这个端口访问');
      return;
    }
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== `http://${allowedHost}`) {
      sendJson(response, 403, { error: '拒绝其他网页来源的请求' });
      return;
    }
    const method = request.method ?? 'GET';
    const url = new URL(request.url ?? '/', `http://${allowedHost}`);
    const pathname = url.pathname;

    if (!pathname.startsWith('/api/') && pathname !== '/api') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendText(response, 405, '只支持 GET/HEAD');
        return;
      }
      const file = staticPath(pathname);
      if (file === undefined || !existsSync(file) || !statSync(file).isFile()) {
        sendText(response, 404, 'not found');
        return;
      }
      const data = readFileSync(file);
      response.writeHead(200, {
        ...securityHeaders(),
        'content-type': MIME.get(extname(file).toLowerCase()) ?? 'application/octet-stream',
        'content-length': data.length,
        'cache-control': 'no-cache',
      });
      response.end(method === 'HEAD' ? undefined : data);
      return;
    }

    if (method === 'GET' && pathname === '/api/status') {
      sendJson(response, 200, await app.status());
      return;
    }
    if (method === 'GET' && pathname === '/api/settings') {
      sendJson(response, 200, { settings: app.settings.publicView() });
      return;
    }
    if (method === 'PUT' && pathname === '/api/settings') {
      const body = await readJson(request);
      if (typeof body.eventDeliveryEnabled !== 'boolean') {
        sendJson(response, 400, { error: 'eventDeliveryEnabled 必须是布尔值' });
        return;
      }
      const wasEnabled = app.settings.eventDeliveryEnabled;
      const publicSettings = app.settings.setEventDeliveryEnabled(body.eventDeliveryEnabled);
      if (wasEnabled === true && publicSettings.eventDeliveryEnabled === false) {
        await app.eventHub.stopAll('用户在网页关闭了事件投递');
      }
      sendJson(response, 200, { settings: publicSettings });
      return;
    }
    if (method === 'POST' && pathname === '/api/models') {
      const body = await readJson(request);
      const model = app.settings.addModel(body);
      sendJson(response, 200, { settings: app.settings.publicView(), model });
      return;
    }
    const modelTestMatch = /^\/api\/models\/([^/]+)\/test$/.exec(pathname);
    if (modelTestMatch !== null && method === 'POST') {
      const modelId = decodeURIComponent(modelTestMatch[1]);
      try {
        const result = await app.testModel(modelId);
        sendJson(response, 200, result);
      } catch (error) {
        const status = Number.isInteger(error?.status) ? error.status : 502;
        sendJson(response, status, { error: error.message });
      }
      return;
    }
    const modelMatch = /^\/api\/models\/([^/]+)$/.exec(pathname);
    if (modelMatch !== null) {
      const modelId = decodeURIComponent(modelMatch[1]);
      if (method === 'PATCH') {
        const body = await readJson(request);
        const model = app.settings.updateModel(modelId, body);
        sendJson(response, 200, { settings: app.settings.publicView(), model });
        return;
      }
      if (method === 'DELETE') {
        const used = app.sessions.countModelUsage(modelId);
        if (used > 0) {
          sendJson(response, 409, {
            error: `这个模型正被 ${used} 个会话使用，不能删除。保留模型才能让这些会话继续工作。`,
          });
          return;
        }
        app.settings.removeModel(modelId);
        sendJson(response, 200, { settings: app.settings.publicView() });
        return;
      }
    }
    if (method === 'POST' && pathname === '/api/prompts') {
      const body = await readJson(request);
      const prompt = app.settings.addPrompt(body);
      sendJson(response, 200, { settings: app.settings.publicView(), prompt });
      return;
    }
    const promptMatch = /^\/api\/prompts\/([^/]+)$/.exec(pathname);
    if (promptMatch !== null) {
      const promptId = decodeURIComponent(promptMatch[1]);
      if (method === 'PATCH') {
        const body = await readJson(request);
        const prompt = app.settings.updatePrompt(promptId, body);
        sendJson(response, 200, { settings: app.settings.publicView(), prompt });
        return;
      }
      if (method === 'DELETE') {
        app.settings.removePrompt(promptId);
        sendJson(response, 200, { settings: app.settings.publicView() });
        return;
      }
    }
    if (method === 'GET' && pathname === '/api/sessions') {
      sendJson(response, 200, { sessions: app.sessions.list() });
      return;
    }
    if (method === 'POST' && pathname === '/api/sessions') {
      const body = await readJson(request);
      const session = app.sessions.create(body);
      sendJson(response, 200, { session: session.snapshot() });
      return;
    }

    const sessionMatch = /^\/api\/sessions\/([^/]+)(\/.*)?$/.exec(pathname);
    if (sessionMatch === null) {
      sendJson(response, 404, { error: '接口不存在' });
      return;
    }
    let sessionId;
    try {
      sessionId = decodeURIComponent(sessionMatch[1]);
    } catch {
      sendJson(response, 400, { error: '会话 id 无效' });
      return;
    }
    const session = app.sessions.get(sessionId);
    if (session === undefined) {
      sendJson(response, 404, { error: '会话不存在' });
      return;
    }
    const rest = sessionMatch[2] ?? '';

    if (rest === '' && method === 'GET') {
      sendJson(response, 200, { session: session.snapshot() });
      return;
    }
    if (rest === '' && method === 'PATCH') {
      const body = await readJson(request);
      if (typeof body.title !== 'string') {
        sendJson(response, 400, { error: 'title 必须是字符串' });
        return;
      }
      session.log.rename(body.title);
      sendJson(response, 200, { session: session.snapshot() });
      return;
    }
    if (rest === '/event-port' && method === 'PUT') {
      const body = await readJson(request);
      const updated = await app.sessions.setEventPort(sessionId, body.eventPort);
      sendJson(response, 200, { session: updated.snapshot() });
      return;
    }
    if (rest === '/event-port' && method === 'DELETE') {
      const updated = await app.sessions.releaseEventPort(sessionId);
      sendJson(response, 200, { session: updated.snapshot() });
      return;
    }
    if (rest === '/continuous-mode' && method === 'PUT') {
      const body = await readJson(request);
      if (typeof body?.enabled !== 'boolean' || Object.keys(body).length !== 1) {
        sendJson(response, 400, { error: '请只提供布尔值 enabled。' });
        return;
      }
      const continuousMode = session.setContinuousMode(body.enabled, { fromUser: true });
      sendJson(response, 200, { continuousMode });
      return;
    }
    if (rest === '/messages' && method === 'POST') {
      const body = await readJson(request);
      const entry = session.sendUserMessage(body.text);
      sendJson(response, 200, { entry });
      return;
    }
    if (rest === '/stop' && method === 'POST') {
      await readJson(request).catch(() => ({}));
      const stopped = await session.stop();
      sendJson(response, 200, { stopped });
      return;
    }
    if (rest === '/events' && method === 'GET') {
      const snapshot = session.snapshot();
      response.writeHead(200, {
        ...securityHeaders(),
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      response.write('retry: 2000\n\n');
      writeSse(response, { type: 'snapshot', session: snapshot });
      const onEvent = (event) => {
        try {
          writeSse(response, event);
        } catch {
          response.destroy();
        }
      };
      const heartbeat = setInterval(() => {
        if (!response.writableEnded) response.write(': ping\n\n');
      }, 15_000);
      heartbeat.unref?.();
      const cleanup = () => {
        clearInterval(heartbeat);
        session.off('event', onEvent);
        sseClients.delete(client);
      };
      const client = { response, close: cleanup };
      sseClients.add(client);
      session.on('event', onEvent);
      request.on('close', cleanup);
      response.on('close', cleanup);
      return;
    }
    if (rest === '/log' && method === 'GET') {
      try {
        const raw = session.log.rawText();
        response.writeHead(200, {
          ...securityHeaders(),
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
          'content-disposition': `inline; filename="session-${session.id}.jsonl"`,
        });
        response.end(raw);
      } catch (error) {
        sendJson(response, 500, { error: error.message });
      }
      return;
    }
    if (rest.startsWith('/assets/') && method === 'GET') {
      const assetId = rest.slice('/assets/'.length);
      const image = session.log.readImage(assetId);
      if (image === undefined) {
        sendJson(response, 404, { error: '资源不存在' });
        return;
      }
      response.writeHead(200, {
        ...securityHeaders(),
        'content-type': image.mimeType,
        'content-length': image.data.length,
        'cache-control': 'private, max-age=31536000, immutable',
      });
      response.end(image.data);
      return;
    }
    const approvalMatch = /^\/approvals\/([^/]+)\/(approve|reject)$/.exec(rest);
    if (approvalMatch !== null && method === 'POST') {
      const callId = decodeURIComponent(approvalMatch[1]);
      await readJson(request).catch(() => ({}));
      if (approvalMatch[2] === 'approve') session.approveToolCall(callId);
      else session.rejectToolCall(callId);
      sendJson(response, 200, { ok: true });
      return;
    }
    const questionMatch = /^\/questions\/([^/]+)\/(answer|cancel)$/.exec(rest);
    if (questionMatch !== null && method === 'POST') {
      const callId = decodeURIComponent(questionMatch[1]);
      const action = questionMatch[2];
      if (action === 'answer') {
        const body = await readJson(request);
        session.answerQuestion(callId, body.answers);
      } else {
        await readJson(request).catch(() => ({}));
        session.cancelQuestion(callId);
      }
      sendJson(response, 200, { ok: true });
      return;
    }

    sendJson(response, 404, { error: '接口不存在' });
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      app.logger?.warn?.(`API 请求失败：${error?.stack ?? error}`);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status = error instanceof QuestionError
        ? 400
        : Number.isInteger(error?.status)
          ? error.status
          : 500;
      const message = error instanceof SessionError || error instanceof QuestionError
        ? error.message
        : status === 500
          ? '服务内部错误'
          : error.message;
      sendJson(response, status, { error: message });
    });
  });
  server.on('clientError', (error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  return server;
}
