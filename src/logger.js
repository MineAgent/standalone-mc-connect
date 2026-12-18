// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

/**
 * 控制台日志。程序不另建全局持久日志；会话内记录由会话 JSONL 承担。
 * @param {NodeJS.ProcessEnv} env 环境。
 * @returns {{info: Function, warn: Function, error: Function, debug: Function}} 日志器。
 */
export function createConsoleLogger(env = process.env) {
  const debugEnabled = env.MINEAGENT_MC_DEBUG === '1';
  const prefix = '[mineagent-mc]';
  return {
    debug: debugEnabled ? (...args) => console.debug(prefix, ...args) : () => {},
    info: (...args) => console.log(prefix, ...args),
    warn: (...args) => console.warn(prefix, ...args),
    error: (...args) => console.error(prefix, ...args),
  };
}
