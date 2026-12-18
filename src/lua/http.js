// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent
// 移植自 dsh-mc-connect 的 lua-http.js（GPL-3.0-only）；已去除 DSH 品牌与路径耦合。
/**
 * MineAgent MC Agent — Lua 脚本的 `mc.request` HTTP 实现。
 *
 * advanced 事件脚本与一次性脚本共用同一套语义：path 必须是相对
 * endpoint、方法白名单、默认 10 秒超时、1 MiB 响应上限，返回
 * `{ ok, status, body, json, error }`，脚本自己决定如何处理非 2xx。
 *
 * @module mineagent-mc/lua-http
 */

/** 单次 `mc.request` 的固定超时。 */
export const LUA_HTTP_TIMEOUT_MS = 10_000;

/** `mc.request` 响应体上限。 */
export const MAX_LUA_HTTP_BYTES = 1024 * 1024;

/** `mc.request` 允许的方法。 */
const LUA_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * 创建一个绑定到游戏侧 HTTP 根地址的 Lua 请求器。
 *
 * @param {string} baseUrl - 例如 `http://127.0.0.1:3420`。
 * @returns {(request: object) => Promise<object>} `mc.request` 实现。
 */
export function createLuaRequester(baseUrl) {
  /**
   * 校验并执行 Lua 脚本的 `mc.request`。
   * @param {object} request - `{ method, path, body, headers }`。
   * @returns {Promise<object>} `{ ok, status, body, json, error }`。
   */
  return async function performLuaRequest(request) {
    try {
      const method = String(request?.method ?? 'GET').toUpperCase();
      if (!LUA_HTTP_METHODS.has(method)) {
        return { ok: false, error: `method not allowed: ${method}` };
      }
      const path = typeof request?.path === 'string' ? request.path : '';
      if (!path.startsWith('/') || path.length > 2_000) {
        return { ok: false, error: 'path must start with "/" and be at most 2000 characters' };
      }
      const headers = {};
      if (request?.headers !== null && typeof request?.headers === 'object') {
        for (const [key, value] of Object.entries(request.headers)) {
          if (typeof value === 'string') headers[key] = value;
          else if (typeof value === 'number' || typeof value === 'boolean') {
            headers[key] = String(value);
          }
        }
      }
      let body;
      if (request?.body !== undefined && request?.body !== null) {
        body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
        if (headers['content-type'] === undefined && headers['Content-Type'] === undefined) {
          headers['content-type'] = 'application/json';
        }
      }
      const url = new URL(`${baseUrl}${path}`);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), LUA_HTTP_TIMEOUT_MS);
      timer.unref?.();
      try {
        const response = await fetch(url, {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' ? undefined : body,
          signal: controller.signal,
        });
        const declared = Number(response.headers.get('content-length') ?? NaN);
        if (Number.isFinite(declared) && declared > MAX_LUA_HTTP_BYTES) {
          return {
            ok: false,
            status: response.status,
            error: `response exceeds ${MAX_LUA_HTTP_BYTES} bytes`,
          };
        }
        const text = await response.text();
        if (Buffer.byteLength(text, 'utf8') > MAX_LUA_HTTP_BYTES) {
          return {
            ok: false,
            status: response.status,
            error: `response exceeds ${MAX_LUA_HTTP_BYTES} bytes`,
          };
        }
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        return {
          ok: response.ok,
          status: response.status,
          body: text,
          ...(json === undefined ? {} : { json }),
        };
      } catch (error) {
        const detail =
          error instanceof Error && error.name === 'AbortError'
            ? `timed out after ${LUA_HTTP_TIMEOUT_MS} ms`
            : error instanceof Error
              ? error.message
              : String(error);
        return { ok: false, error: `mc request failed: ${detail}` };
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
}
