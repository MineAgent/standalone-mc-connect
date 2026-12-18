// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_PORT = 3423;
const DEFAULT_MC_URL = 'http://127.0.0.1:3420';
const DEFAULT_EVENT_HOST = '127.0.0.1';
const DEFAULT_EVENT_PORT = 3422;

/**
 * 读取一个整数环境变量；格式不对时直接报错，避免静默用错端口。
 * @param {NodeJS.ProcessEnv} env 环境。
 * @param {string} name 变量名。
 * @param {number} fallback 默认值。
 * @param {number} min 最小值。
 * @param {number} max 最大值。
 * @returns {number} 端口或数字。
 */
function envInteger(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} 必须是 ${min}–${max} 之间的整数`);
  }
  return value;
}

/**
 * 读取地址类的环境变量，并保证它是 http(s) URL。
 * @param {NodeJS.ProcessEnv} env 环境。
 * @param {string} name 变量名。
 * @param {string} fallback 默认值。
 * @returns {string} 去掉末尾斜杠的 URL。
 */
function envUrl(env, name, fallback) {
  const raw = env[name];
  const value = raw === undefined || raw === '' ? fallback : raw;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} 不是合法 URL：${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} 只支持 http/https`);
  }
  return value.replace(/\/+$/, '');
}

/**
 * 本程序的路径与外部服务地址。
 * @param {NodeJS.ProcessEnv} [env] 环境变量。
 * @returns {{
 *   host: string,
 *   port: number,
 *   dataDir: string,
 *   sessionsDir: string,
 *   settingsPath: string,
 *   mcBaseUrl: string,
 *   eventHost: string,
 *   eventPort: number,
 *   batchWindowMs: number,
 *   luaCommand: string,
 *   sessionEventCatalogUrl: string,
 * }} 配置。
 */
export function resolveConfig(env = process.env) {
  const dataDir = env.MINEAGENT_MC_DATA_DIR
    ?? join(homedir(), '.local', 'share', 'mineagent-mc-agent');
  const mcBaseUrl = envUrl(env, 'MINEAGENT_MC_URL', DEFAULT_MC_URL);
  return {
    // 监听地址固定为本机 IPv4；只有端口允许测试覆盖。
    host: '127.0.0.1',
    port: envInteger(env, 'MINEAGENT_MC_PORT', DEFAULT_PORT, 1, 65_535),
    dataDir,
    sessionsDir: join(dataDir, 'sessions'),
    settingsPath: join(dataDir, 'settings.json'),
    mcBaseUrl,
    eventHost: env.MINEAGENT_MC_EVENT_HOST ?? DEFAULT_EVENT_HOST,
    eventPort: envInteger(env, 'MINEAGENT_MC_EVENT_PORT', DEFAULT_EVENT_PORT, 1, 65_535),
    batchWindowMs: 500,
    luaCommand: env.MINEAGENT_MC_LUA ?? 'lua',
    sessionEventCatalogUrl: `${mcBaseUrl}/evt/`,
  };
}
