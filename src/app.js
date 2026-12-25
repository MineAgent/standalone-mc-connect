// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

import { resolveConfig } from './config.js';
import { Settings } from './settings.js';
import { McClients, mcPortFromBaseUrl } from './mc/http.js';
import { EventHub } from './events/hub.js';
import { ToolRuntime } from './tools/runtime.js';
import { SessionManager } from './agent/manager.js';
import { testConnection } from './llm/client.js';
import { createHttpServer } from './server/http.js';
import { createConsoleLogger } from './logger.js';

/**
 * 应用整体：设置、会话、事件、HTTP 服务。
 */
export class Application {
  /**
   * @param {object} [options] 选项。
   * @param {ReturnType<typeof resolveConfig>} [options.config] 配置。
   * @param {object} [options.logger] 控制台日志。
   * @param {typeof fetch} [options.fetchImpl] 测试用 fetch。
   * @param {Function} [options.llmCall] 测试用模型调用。
   */
  constructor(options = {}) {
    this.config = options.config ?? resolveConfig();
    this.logger = options.logger ?? createConsoleLogger();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.port = this.config.port;
    this.defaultMcPort = mcPortFromBaseUrl(this.config.mcBaseUrl);
    this.defaultEventPort = this.config.eventPort;
    this.settings = new Settings(this.config.settingsPath);
    this.clients = new McClients(this.config.mcBaseUrl);
    this.eventHub = new EventHub({
      host: this.config.eventHost,
      port: this.config.eventPort,
      batchWindowMs: this.config.batchWindowMs,
      baseUrl: this.config.mcBaseUrl,
      luaCommand: this.config.luaCommand,
      settings: this.settings,
      logger: this.logger,
    });
    this.tools = new ToolRuntime({
      clients: this.clients,
      baseUrl: this.config.mcBaseUrl,
      luaCommand: this.config.luaCommand,
      eventHub: this.eventHub,
      settings: this.settings,
      logger: this.logger,
      fetchImpl: this.fetchImpl,
    });
    this.sessions = new SessionManager({
      sessionsDir: this.config.sessionsDir,
      settings: this.settings,
      tools: this.tools,
      eventHub: this.eventHub,
      mcBaseUrl: this.config.mcBaseUrl,
      defaultMcPort: this.defaultMcPort,
      defaultEventPort: this.defaultEventPort,
      logger: this.logger,
      llmCall: options.llmCall,
    });
    this.server = undefined;
    this.sseClients = new Set();
    this.stopping = undefined;
  }

  /** 主页面地址（只使用 IPv4 回环）。 */
  get url() {
    return `http://${this.config.host}:${this.port}`;
  }

  /**
   * 启动 HTTP 服务。
   * @returns {Promise<void>}
   */
  async start() {
    this.server = createHttpServer(this);
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server?.off('listening', onListening);
        if (error.code === 'EADDRINUSE') {
          reject(new Error(`端口 ${this.config.host}:${this.config.port} 已被占用，无法启动。`));
        } else {
          reject(error);
        }
      };
      const onListening = () => {
        this.server?.off('error', onError);
        const address = this.server.address();
        if (address !== null && typeof address === 'object') this.port = address.port;
        this.logger?.info?.(`网页与 API 已启动：http://${this.config.host}:${this.port}`);
        this.logger?.info?.(`Minecraft HTTP 默认端口：${this.defaultMcPort}；事件接收默认端口：${this.config.eventHost}:${this.defaultEventPort}（可在新建会话时指定）`);
        if (this.sessions.errors.length > 0) {
          this.logger?.warn?.(`有 ${this.sessions.errors.length} 个会话文件无法加载，文件仍保留在原处。`);
        }
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen({ host: this.config.host, port: this.config.port });
    });
  }

  /**
   * 当前状态：模型、事件监听、游戏 HTTP。Minecraft 检查有短超时，不阻塞太久。
   * @returns {Promise<object>} 状态。
   */
  async status() {
    let mc;
    try {
      const response = await this.fetchImpl(`${this.config.mcBaseUrl}/`, {
        method: 'GET',
        signal: AbortSignal.timeout(1_500),
      });
      await response.body?.cancel?.().catch(() => {});
      mc = { ok: response.ok, url: this.config.mcBaseUrl, status: response.status };
    } catch (error) {
      mc = {
        ok: false,
        url: this.config.mcBaseUrl,
        error: error instanceof Error
          ? `${error.message}${error.cause?.code ? `（${error.cause.code}）` : ''}`
          : String(error),
      };
    }
    return {
      ok: true,
      modelConfigured: this.settings.hasReadyModel(),
      sessions: this.sessions.sessions.size,
      eventListener: this.eventHub.listenerStatus(),
      defaultPorts: {
        mcPort: this.defaultMcPort,
        eventPort: this.defaultEventPort,
      },
      mc,
      dataDir: this.config.dataDir,
    };
  }

  /**
   * 用已保存的设置测试模型连接。
   * @returns {Promise<{ok: true}>} 成功。
   */
  async testModel(modelId) {
    const profile = this.settings.getModel(modelId);
    if (profile === undefined) {
      const error = new Error('模型不存在');
      error.status = 404;
      throw error;
    }
    return testConnection(profile, this.fetchImpl);
  }

  /** 关闭服务：停止 SSE、会话运行、事件监听和 HTTP 服务。 */
  async stop() {
    if (this.stopping !== undefined) return this.stopping;
    this.stopping = (async () => {
      for (const client of [...this.sseClients]) {
        try {
          client.response.end();
        } catch {
          // 连接可能已关闭。
        }
      }
      this.sseClients.clear();
      await this.sessions.dispose();
      await this.eventHub.dispose();
      if (this.server !== undefined) {
        const server = this.server;
        this.server = undefined;
        await new Promise((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
      }
      this.logger?.info?.('服务已关闭');
    })();
    return this.stopping;
  }
}
