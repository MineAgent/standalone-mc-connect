// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

import { AgentSession } from './session.js';
import { SYSTEM_PROMPT } from './prompt.js';
import { buildToolDefinitions } from '../tools/definitions.js';
import { SessionLog, loadSessionLogs } from '../sessions/log.js';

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
   * @param {object} [options.logger] 控制台日志。
   * @param {typeof import('../llm/client.js').streamChat} [options.llmCall] 测试注入。
   */
  constructor({ sessionsDir, settings, tools, eventHub, logger, llmCall }) {
    this.sessionsDir = sessionsDir;
    this.settings = settings;
    this.tools = tools;
    this.eventHub = eventHub;
    this.logger = logger;
    this.llmCall = llmCall;
    this.sessions = new Map();
    this.errors = [];
    this.#load();
  }

  /** 加载磁盘上的会话；损坏的会话保留文件但不加载。 */
  #load() {
    const { logs, errors } = loadSessionLogs(this.sessionsDir, { logger: this.logger });
    this.errors = errors;
    for (const log of logs) {
      this.sessions.set(log.id, this.#wrap(log));
    }
  }

  /**
   * 给日志加上运行时。
   * @param {SessionLog} log 日志。
   * @returns {AgentSession} 会话。
   */
  #wrap(log) {
    return new AgentSession({
      log,
      settings: this.settings,
      tools: this.tools,
      eventHub: this.eventHub,
      logger: this.logger,
      llmCall: this.llmCall,
    });
  }

  /**
   * 新建会话。系统 prompt、工具定义快照、所选模型和图片策略在此时固定。
   * @param {{title?: string, modelId?: string, promptId?: string}} [options] 选项。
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
    const title = options.title?.trim().slice(0, 80) ?? '';
    const log = SessionLog.create(this.sessionsDir, {
      title,
      systemPrompt,
      tools: buildToolDefinitions(),
      imagePolicy: profile.supportsImages === true,
      modelId: profile.id,
    });
    const session = this.#wrap(log);
    this.sessions.set(session.id, session);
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
