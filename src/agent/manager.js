// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

import { AgentSession } from './session.js';
import { SYSTEM_PROMPT } from './prompt.js';
import { buildToolDefinitions } from '../tools/definitions.js';
import { SessionLog, loadSessionLogs } from '../sessions/log.js';
import { mcBaseUrlForPort } from '../mc/http.js';

/**
 * 端口参数错误。
 * @param {unknown} value 输入。
 * @param {string} field 字段名。
 * @returns {number} 端口。
 */
function requirePort(value, field) {
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    const error = new Error(`${field} 必须是 1–65535 之间的整数`);
    error.status = 400;
    throw error;
  }
  return value;
}

/**
 * 创建带 HTTP 状态码的错误。
 * @param {string} message 消息。
 * @param {number} status 状态码。
 * @returns {Error} 错误。
 */
function httpError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/**
 * 管理所有持久会话。会话只能创建、读取和重命名，不能删除。
 */
export class SessionManager {
  /**
   * @param {object} options 依赖。
   * @param {string} options.sessionsDir 会话根目录。
   * @param {object} options.settings Settings。
   * @param {object} options.tools ToolRuntime。
   * @param {object} options.eventHub EventHub。
   * @param {string} [options.mcBaseUrl] 默认 Minecraft HTTP 根地址。
   * @param {number} [options.defaultMcPort] 默认 MC HTTP 端口。
   * @param {number} [options.defaultEventPort] 默认事件接收端口。
   * @param {object} [options.logger] 控制台日志。
   * @param {typeof import('../llm/client.js').streamChat} [options.llmCall] 测试注入。
   */
  constructor({
    sessionsDir,
    settings,
    tools,
    eventHub,
    mcBaseUrl = 'http://127.0.0.1:3420',
    defaultMcPort = 3420,
    defaultEventPort = 3422,
    logger,
    llmCall,
  }) {
    this.sessionsDir = sessionsDir;
    this.settings = settings;
    this.tools = tools;
    this.eventHub = eventHub;
    this.mcBaseUrl = mcBaseUrl;
    this.defaultMcPort = defaultMcPort;
    this.defaultEventPort = defaultEventPort;
    this.logger = logger;
    this.llmCall = llmCall;
    this.sessions = new Map();
    this.errors = [];
    this.eventPortOwners = new Map();
    this.#load();
  }

  /** 加载磁盘上的会话；损坏的会话保留文件但不加载。 */
  #load() {
    const { logs, errors } = loadSessionLogs(this.sessionsDir, { logger: this.logger });
    this.errors = errors;
    for (const log of logs) {
      if (log.eventPort !== null) {
        const owner = this.eventPortOwners.get(log.eventPort);
        if (owner !== undefined) {
          this.logger?.warn?.(`事件端口 ${log.eventPort} 同时出现在会话 ${owner} 和 ${log.id}；已把后者视为未设置端口。`);
          log.setEventPort(null);
        } else {
          this.eventPortOwners.set(log.eventPort, log.id);
        }
      }
      this.sessions.set(log.id, this.#wrap(log));
    }
  }

  /**
   * 给日志加上运行时。
   * @param {SessionLog} log 日志。
   * @returns {AgentSession} 会话。
   */
  #wrap(log) {
    const mcPort = log.mcPort ?? this.defaultMcPort;
    return new AgentSession({
      log,
      settings: this.settings,
      tools: this.tools,
      eventHub: this.eventHub,
      mcBaseUrl: mcBaseUrlForPort(this.mcBaseUrl, mcPort),
      defaultMcPort: this.defaultMcPort,
      logger: this.logger,
      llmCall: this.llmCall,
    });
  }

  /**
   * 新建会话。系统 prompt、工具定义快照、所选模型、图片策略和端口在此时固定。
   * @param {{title?: string, modelId?: string, promptId?: string, mcPort?: number, eventPort?: number}} [options] 选项。
   * @returns {AgentSession} 新会话。
   */
  create(options = {}) {
    if (options.title !== undefined && typeof options.title !== 'string') {
      const error = new Error('标题必须是字符串');
      error.status = 400;
      throw error;
    }
    if (typeof options.modelId !== 'string' || options.modelId.length === 0) {
      const error = new Error('开始会话前必须选择一个已添加的模型');
      error.status = 400;
      throw error;
    }
    const profile = this.settings.getModel(options.modelId);
    if (profile === undefined) {
      const error = new Error('所选模型不存在，请重新选择');
      error.status = 400;
      throw error;
    }
    if (!this.settings.modelView(options.modelId)?.ready) {
      const error = new Error(`模型“${profile.name}”还未配置完整，不能用于新会话`);
      error.status = 400;
      throw error;
    }
    let systemPrompt = SYSTEM_PROMPT;
    if (options.promptId !== undefined && options.promptId !== null) {
      if (typeof options.promptId !== 'string') {
        const error = new Error('预设 prompt id 必须是字符串');
        error.status = 400;
        throw error;
      }
      if (options.promptId.length > 0) {
        const prompt = this.settings.getPrompt(options.promptId);
        if (prompt === undefined) {
          const error = new Error('所选预设 prompt 不存在，请重新选择');
          error.status = 400;
          throw error;
        }
        // 用户选择了“替换系统 prompt”的预设：完整采用预设内容，不附加基础规则。
        systemPrompt = prompt.content;
      }
    }
    const mcPort = options.mcPort === undefined
      ? this.defaultMcPort
      : requirePort(options.mcPort, 'mcPort');
    const eventPort = options.eventPort === undefined
      ? this.defaultEventPort
      : requirePort(options.eventPort, 'eventPort');
    const owner = this.eventPortOwners.get(eventPort);
    if (owner !== undefined) {
      const ownerSession = this.sessions.get(owner);
      const label = ownerSession === undefined ? owner : `${ownerSession.log.title || '新会话'}（${owner}）`;
      throw httpError(`事件端口 ${eventPort} 已被会话“${label}”占用，请指定其他端口或先释放该端口。`, 409);
    }
    const title = options.title?.trim().slice(0, 80) ?? '';
    const log = SessionLog.create(this.sessionsDir, {
      title,
      systemPrompt,
      tools: buildToolDefinitions(),
      imagePolicy: profile.supportsImages === true,
      modelId: profile.id,
      mcPort,
      eventPort,
    });
    this.eventPortOwners.set(eventPort, log.id);
    const session = this.#wrap(log);
    this.sessions.set(session.id, session);
    return session;
  }

  /**
   * 设置或更换会话的事件接收端口。
   * @param {string} id 会话 id。
   * @param {unknown} rawPort 新端口。
   * @returns {Promise<AgentSession>} 会话。
   */
  async setEventPort(id, rawPort) {
    const session = this.sessions.get(id);
    if (session === undefined) throw httpError('会话不存在', 404);
    const port = requirePort(rawPort, 'eventPort');
    const owner = this.eventPortOwners.get(port);
    if (owner !== undefined && owner !== id) {
      const ownerSession = this.sessions.get(owner);
      const label = ownerSession === undefined ? owner : `${ownerSession.log.title || '新会话'}（${owner}）`;
      throw httpError(`事件端口 ${port} 已被会话“${label}”占用，请指定其他端口或先释放该端口。`, 409);
    }
    if (session.releasingPort || session.stopping || session.active || session.jobs.size > 0 || session.pendingQuestion !== undefined || session.pendingApproval !== undefined) {
      throw httpError('会话正在运行，请先停止当前活动再修改事件端口。', 409);
    }
    if (session.log.eventPort === port) return session;
    if (this.eventHub.status(id).status === 'active') {
      throw httpError('会话的事件订阅仍在运行，请先停止订阅或释放端口后再更换。', 409);
    }
    const oldPort = session.log.eventPort;
    session.setEventPort(port);
    if (oldPort !== null) this.eventPortOwners.delete(oldPort);
    this.eventPortOwners.set(port, id);
    return session;
  }

  /**
   * 释放会话的事件接收端口。释放后继续会话前必须重新设置。
   * @param {string} id 会话 id。
   * @returns {Promise<AgentSession>} 会话。
   */
  async releaseEventPort(id) {
    const session = this.sessions.get(id);
    if (session === undefined) throw httpError('会话不存在', 404);
    const oldPort = session.eventPort;
    await session.releaseEventPort();
    if (oldPort !== null && session.eventPort !== oldPort && this.eventPortOwners.get(oldPort) === id) {
      this.eventPortOwners.delete(oldPort);
    }
    return session;
  }

  /**
   * 按 id 获取会话。
   * @param {string} id 会话 id。
   * @returns {AgentSession | undefined} 会话。
   */
  get(id) {
    return this.sessions.get(id);
  }

  /**
   * 会话摘要列表，按最近更新排序。
   * @returns {object[]} 摘要。
   */
  list() {
    return [...this.sessions.values()]
      .map((session) => {
        const summary = session.log.summary();
        const selection = this.settings.resolveSessionModel(session.log.header);
        const view = selection.id === undefined ? undefined : this.settings.modelView(selection.id);
        return {
          ...summary,
          portReady: session.portReady,
          modelId: selection.id,
          modelName: view?.name ?? (selection.id === undefined ? '未选择模型' : '模型不存在'),
          modelReady: view?.ready === true,
        };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * 统计有多少个会话正在使用某个模型。旧会话按默认回退模型计算。
   * @param {string} modelId 模型 id。
   * @returns {number} 会话数。
   */
  countModelUsage(modelId) {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (this.settings.resolveSessionModel(session.log.header).id === modelId) count += 1;
    }
    return count;
  }

  /** 关闭所有会话的运行资源。会话文件和日志保留。 */
  async dispose() {
    await Promise.allSettled([...this.sessions.values()].map((session) => session.dispose('服务关闭')));
  }
}
