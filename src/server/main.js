// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

import { Application } from '../app.js';

/**
 * 启动入口。
 */
async function main() {
  const app = new Application();
  await app.start();
  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    app.logger?.info?.(`收到 ${signal}，正在关闭…`);
    try {
      await app.stop();
    } catch (error) {
      console.error(error);
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('uncaughtException', (error) => {
    console.error('[mineagent-mc] 未捕获异常', error);
  });
  process.on('unhandledRejection', (error) => {
    console.error('[mineagent-mc] 未处理的 Promise 拒绝', error);
  });
}

main().catch((error) => {
  console.error(`[mineagent-mc] 启动失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
