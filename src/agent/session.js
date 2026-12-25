// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { buildModelContext } from './context.js';
import { normalizeAnswers } from './questions.js';
import { streamChat } from '../llm/client.js';
import { normalizeTokenUsage } from '../llm/usage.js';

const RETRY_DELAYS_MS = [1000, 2000, 4000];

/**
 * 会话操作错误，会作为 API 错误返回。
 */
export class SessionError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.name = 'SessionError';
    this.status = status;
  }
}

/**
 * 用户取消提问时，工具调用以错误结束，但模型可以继续处理别的选择。
 */
export class QuestionCanceledError extends Error {
  constructor(message = 'The user canceled the question.') {
    super(message);
    this.name = 'QuestionCanceledError';
  }
}

/**
 * 统一判断取消错误。
 * @param {unknown} error 错误。
 * @returns {boolean} 是否取消。
 */
function isAbortError(error) {
  return error?.name === 'AbortError' || error instanceof DOMException && error.name === 'AbortError';
}

/**
 * 构造取消错误对象。
 * @returns {Error} 错误。
 */
function abortError() {
  const error = new Error('操作已停止');
  error.name = 'AbortError';
  return error;
}

/**
 * 精简错误文本。
 * @param {unknown} error 错误。
 * @returns {string} 文本。
 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 从 content 块中拼出文本。
 * @param {object[]} content 内容块。
 * @returns {string} 文本。
 */
function contentText(content) {
  return (Array.isArray(content) ? content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * 从 content 块中取出图片。
 * @param {object[]} content 内容块。
 * @returns {object[]} 图片块。
 */
function contentImages(content) {
  return (Array.isArray(content) ? content : [])
    .filter((block) => block?.type === 'image' && typeof block.assetId === 'string');
}

/**
 * 生成不重复的 8 位任务 id。
 * @param {Map<string, object>} jobs 已有任务。
 * @returns {string} id。
 */
function jobIdFor(jobs) {
  for (;;) {
    const id = randomBytes(4).toString('hex');
    if (!jobs.has(id)) return id;
  }
}

/**
 * 一个持久会话的运行时。会话文件是唯一持久记录；模型、工具、事件和提问都围绕它工作。
 */
export class AgentSession extends EventEmitter {
  /**
   * @param {object} options 选项。
   * @param {import('../sessions/log.js').SessionLog} options.log 持久日志。
   * @param {import('../settings.js').Settings} options.settings 设置。
   * @param {object} options.tools 工具运行时。
   * @param {object} options.eventHub 事件总线。
   * @param {string} [options.mcBaseUrl] 本会话的 Minecraft HTTP 根地址。
   * @param {number} [options.defaultMcPort] 旧会话未写入 mcPort 时的默认端口。
   * @param {object} [options.logger] 控制台日志。
   * @param {typeof streamChat} [options.llmCall] 测试注入。
   */
  constructor({ log, settings, tools, eventHub, mcBaseUrl, defaultMcPort = 3420, logger, llmCall = streamChat }) {
    super();
    this.log = log;
    this.settings = settings;
    this.tools = tools;
    this.eventHub = eventHub;
    this.defaultMcPort = defaultMcPort;
    this.mcBaseUrl = mcBaseUrl ?? `http://127.0.0.1:${log.mcPort ?? defaultMcPort}`;
    this.logger = logger;
    this.llmCall = llmCall;

    this.active = false;
    this.activePromise = undefined;
    this.abortController = undefined;
    this.pendingInputs = [];
    this.stopping = false;
    this.releasingPort = false;
    this.stopRequested = false;
    this.status = 'idle';
    this.lastError = undefined;
    this.pendingQuestion = undefined;
    this.pendingApproval = undefined;
    this.jobs = new Map();
    this.waitJobId = undefined;
    this.continuousMode = false;
    this.continuationTimer = undefined;
    this.subscription = undefined;
    this.streamId = undefined;

    this.onLogAppend = (entry) => {
      this.emit('event', { type: 'entry', entry });
    };
    this.log.on('append', this.onLogAppend);
  }

  /** 会话 id。 */
  get id() {
    return this.log.id;
  }

  /** 本会话使用的 Minecraft HTTP 端口；旧会话回退默认端口。 */
  get mcPort() {
    return this.log.mcPort ?? this.defaultMcPort;
  }

  /** 本会话绑定的事件接收端口；null 表示未设置。 */
  get eventPort() {
    return this.log.eventPort;
  }

  /** 事件端口是否可用。 */
  get portReady() {
    return Number.isInteger(this.log.eventPort);
  }

  /** 检查继续运行前事件端口已经设置。 */
  #requirePort() {
    if (this.releasingPort) throw new SessionError('会话正在释放事件端口，请稍后再试。', 409);
    if (!this.portReady) {
      throw new SessionError('This session has no event receiving port configured. Set the port before continuing.', 409);
    }
  }

  /**
   * 更新本会话的事件端口并通知页面；端口占用由 SessionManager 管理。
   * @param {number | null} port 新端口或 null。
   * @returns {object} 日志记录。
   */
  setEventPort(port) {
    const entry = this.log.setEventPort(port);
    if (port === null) this.setContinuousMode(false);
    this.emit('event', {
      type: 'ports',
      mcPort: this.mcPort,
      eventPort: this.eventPort,
      portReady: this.portReady,
    });
    return entry;
  }

  /**
   * 释放本会话的事件端口；有事件订阅时先结束订阅。
   * @returns {Promise<void>}
   */
  async releaseEventPort() {
    if (this.releasingPort || this.stopping || this.active || this.jobs.size > 0 || this.pendingQuestion !== undefined || this.pendingApproval !== undefined) {
      throw new SessionError('会话正在运行，请先停止当前活动再释放事件端口。', 409);
    }
    if (!this.portReady) return;
    this.releasingPort = true;
    try {
      await this.eventHub.stopSession(this.id, '释放事件端口', false);
      this.setEventPort(null);
    } finally {
      this.releasingPort = false;
    }
  }

  /**
   * 检查当前模型设置是否能继续这个会话。
   * 会话创建时固定的图片策略不能被悄悄改写。
   * @returns {{baseUrl: string, model: string, apiKey: string, supportsImages: boolean}} 模型设置。
   */
  #usableModel() {
    const selection = this.settings.resolveSessionModel(this.log.header);
    const usable = this.settings.usableModel(selection.id);
    if (usable.error !== undefined) throw new SessionError(usable.error, 409);
    const model = usable.profile;
    if (this.log.header.imagePolicy === true && model.supportsImages !== true) {
      throw new SessionError(
        `这个会话创建时启用了图片输入，但所选模型“${model.name}”目前不支持图片。请换回支持图片的模型配置，或新建会话；本程序不会删除旧历史中的图片来强行继续。`,
        409,
      );
    }
    return model;
  }

  /**
   * 给页面的模型信息；不存在或缺失时也让页面知道所选 id。
   * @returns {object | null} 模型公开信息。
   */
  #modelInfo() {
    const selection = this.settings.resolveSessionModel(this.log.header);
    if (selection.id === undefined) return null;
    const view = this.settings.modelView(selection.id);
    return view === undefined
      ? {
        id: selection.id,
        name: '模型不存在',
        baseUrl: '',
        model: '',
        supportsImages: false,
        hasApiKey: false,
        ready: false,
        missing: true,
      }
      : view;
  }

  /** 仅在当前服务进程内生效；开启本身不会启动模型。 */
  setContinuousMode(enabled, { fromUser = false } = {}) {
    if (typeof enabled !== 'boolean') throw new SessionError('enabled must be a boolean.', 400);
    if (enabled) {
      if (this.stopping) throw new SessionError('会话正在停止。', 409);
      this.#requirePort();
    }
    if (enabled === this.continuousMode) return enabled;
    if (!enabled) this.#cancelContinuation();
    this.continuousMode = enabled;
    this.emit('event', { type: 'continuous_mode', continuousMode: enabled });
    if (fromUser) {
      this.injectContext({ kind: 'runtime', event: 'continuous_mode' }, [{
        type: 'text', text: `The user ${enabled ? 'enabled' : 'disabled'} continuous mode for this session. This is a setting change, not a new task.`,
      }], { wake: false });
    }
    return enabled;
  }

  #cancelContinuation() {
    clearTimeout(this.continuationTimer);
    this.continuationTimer = undefined;
  }

  #canContinue() {
    return this.continuousMode && !this.active && !this.stopping && !this.stopRequested
      && !this.releasingPort && this.portReady && this.waitJobId === undefined
      && !this.pendingQuestion && !this.pendingApproval;
  }

  #scheduleContinuation() {
    if (!this.#canContinue() || this.continuationTimer !== undefined) return;
    this.continuationTimer = setTimeout(() => {
      this.continuationTimer = undefined;
      if (!this.#canContinue()) return;
      const canToggle = this.log.header.tools.some(tool => tool.name === 'set_continuous_mode');
      try {
        this.injectContext({ kind: 'runtime', event: 'continuous_wake' }, [{
          type: 'text',
          text: 'Automatic wake (continuous mode). Continue the current task. Use wait for a delay.'
            + (canToggle ? ' Disable continuous mode with set_continuous_mode when done, blocked, or awaiting user input.' : ''),
        }]);
      } catch (error) {
        this.setContinuousMode(false);
        this.lastError = errorText(error);
        this.#setStatus('error', this.lastError);
      }
    }, 1000);
  }

  #wake() {
    this.kick();
  }

  /**
   * 没有运行中任务时启动一次 Agent 运行。
   */
  kick() {
    if (this.stopping || this.active || this.releasingPort || !this.portReady) return;
    this.#cancelContinuation();
    const controller = new AbortController();
    this.active = true;
    this.abortController = controller;
    this.lastError = undefined;
    this.#setStatus('running');
    this.activePromise = this.#run(controller.signal)
      .catch((error) => {
        // #run 自己处理正常错误；这里只兜底防止 Promise 未处理。
        this.logger?.warn?.(`Agent 运行出现未处理错误：${errorText(error)}`);
      })
      .finally(() => {
        const previousStatus = this.lastRunStatus;
        this.active = false;
        this.abortController = undefined;
        this.activePromise = undefined;
        this.streamId = undefined;
        if (previousStatus !== 'finished') this.setContinuousMode(false);
        if (this.stopping || this.stopRequested) {
          this.#setStatus(this.lastError ? 'error' : 'idle');
        } else if (previousStatus === 'error') {
          this.#setStatus('error');
        } else {
          this.#setStatus('idle');
          if (previousStatus === 'finished') this.#scheduleContinuation();
        }
      });
  }

  /**
   * 提交运行中收到的待处理输入，按到达顺序追加为正式消息。
   * @returns {number} 需要继续调用模型的输入条数。
   */
  #commitPending() {
    let committed = 0;
    while (this.pendingInputs.length > 0) {
      const item = this.pendingInputs[0];
      if (item.kind === 'user') {
        this.log.appendUserMessage(contentText(item.content), { pendingId: item.id });
      } else {
        this.log.appendContext(item.source, item.content, { pendingId: item.id });
      }
      this.pendingInputs.shift();
      if (item.wake !== false) committed += 1;
    }
    return committed;
  }

  /**
   * 停止时只取消未处理的用户指令。已收到的事件和工具结果按原顺序入账，不唤醒模型。
   * @param {string} reason 原因。
   */
  #settlePendingOnStop(reason) {
    const userIds = this.pendingInputs.filter((item) => item.kind === 'user').map((item) => item.id);
    if (userIds.length > 0) {
      this.log.appendPendingDiscarded(userIds, reason);
      this.pendingInputs = this.pendingInputs.filter((item) => item.kind !== 'user');
    }
    this.#commitPending();
  }

  /**
   * 记录一次未正常完成的助手步骤结束状态。
   * @param {string} streamId 流 id。
   * @param {string} runId 运行 id。
   * @param {'aborted'|'error'} status 状态。
   * @param {string} [message] 错误说明。
   */
  #appendAssistantFinished(streamId, runId, status, message) {
    try {
      this.log.append({
        type: 'assistant_finished',
        streamId,
        runId,
        status,
        ...(message === undefined ? {} : { message }),
      });
    } catch (error) {
      this.logger?.warn?.(`记录助手结束状态失败：${errorText(error)}`);
    }
  }

  /**
   * 更新运行状态并广播。
   * @param {'idle'|'running'|'waiting_user'|'error'} status 状态。
   * @param {string} [message] 说明。
   */
  #setStatus(status, message) {
    this.status = status;
    this.emit('event', {
      type: 'run',
      status,
      ...(message === undefined ? {} : { message }),
    });
  }

  /**
   * 一个 Agent 运行链。每个模型步骤都可能产生工具调用和后续步骤。
   * @param {AbortSignal} signal 取消信号。
   * @returns {Promise<void>}
   */
  async #run(signal) {
    const runId = randomUUID();
    let status = 'finished';
    this.lastRunStatus = undefined;
    try {
      this.log.append({ type: 'run_started', runId });
      if (!this.stopping) this.#commitPending();
      let retries = 0;
      while (!signal.aborted) {
        const model = this.#usableModel();
        const context = buildModelContext(this.log, {
          imagesEnabled: this.log.header.imagePolicy === true,
          currentModel: model.model,
        });
        const streamId = randomUUID();
        this.streamId = streamId;
        this.log.append({
          type: 'assistant_started',
          streamId,
          runId,
          model: model.model,
        });
        this.emit('event', { type: 'assistant_start', streamId });
        let result;
        try {
          result = await this.llmCall({
            settings: model,
            messages: context.messages,
            tools: context.tools,
            signal,
            onText: (text) => {
              if (!signal.aborted) this.emit('event', { type: 'assistant_delta', streamId, text });
            },
            onReasoning: (text) => {
              if (!signal.aborted) this.emit('event', { type: 'assistant_reasoning', streamId, text });
            },
          });
        } catch (error) {
          const aborted = signal.aborted || isAbortError(error);
          this.streamId = undefined;
          this.#appendAssistantFinished(
            streamId,
            runId,
            aborted ? 'aborted' : 'error',
            aborted ? undefined : errorText(error),
          );
          this.emit('event', { type: 'assistant_abort', streamId });
          if (aborted) {
            status = 'stopped';
            break;
          }
          // 仅重试尚未提交的模型步骤，不重放工具，也不提前提交排队输入。
          if ((error?.retryable || error?.name === 'TimeoutError') && retries < RETRY_DELAYS_MS.length) {
            const waitMs = Math.max(RETRY_DELAYS_MS[retries], error.retryAfterMs ?? 0);
            if (waitMs > 60_000) throw error;
            retries += 1;
            this.#setStatus('running', `模型请求失败，${Math.ceil(waitMs / 1000)} 秒后重试（${retries}/${RETRY_DELAYS_MS.length}）`);
            await delay(waitMs, undefined, { signal });
            if (!signal.aborted) this.#setStatus('running');
            continue;
          }
          throw error;
        }
        retries = 0;
        if (signal.aborted) {
          this.streamId = undefined;
          this.#appendAssistantFinished(streamId, runId, 'aborted');
          this.emit('event', { type: 'assistant_abort', streamId });
          status = 'stopped';
          break;
        }
        if ((result.content?.length ?? 0) === 0 && result.toolCalls.length === 0) {
          this.streamId = undefined;
          const message = '模型返回了空响应，没有文本也没有工具调用。';
          this.#appendAssistantFinished(streamId, runId, 'error', message);
          this.emit('event', { type: 'assistant_abort', streamId });
          throw new SessionError(message, 502);
        }
        this.streamId = undefined;
        const usage = normalizeTokenUsage(result.usage);
        const assistantEntry = this.log.append({
          type: 'assistant_message',
          id: randomUUID(),
          streamId,
          content: result.content.length > 0 ? [{ type: 'text', text: result.content }] : [],
          tool_calls: result.toolCalls.map((call) => ({
            id: call.id,
            name: call.name,
            arguments: call.arguments,
          })),
          ...(result.reasoning.length > 0 ? { reasoning: result.reasoning } : {}),
          ...(usage === undefined ? {} : { usage }),
          model: model.model,
        });
        let aborted = false;
        if (result.toolCalls.length > 0) {
          aborted = await this.#executeToolCalls(assistantEntry, signal);
        }
        if (aborted || signal.aborted || this.stopping) {
          status = 'stopped';
          break;
        }
        // 当前步骤的助手消息和全部工具结果写完后，再按到达顺序提交待处理输入。
        const committed = this.#commitPending();
        if (result.toolCalls.length === 0 && committed === 0) {
          status = 'finished';
          break;
        }
      }
      if (signal.aborted && status !== 'stopped') status = 'stopped';
    } catch (error) {
      if (signal.aborted || this.stopRequested) {
        status = 'stopped';
      } else {
        status = 'error';
        const message = errorText(error);
        this.lastError = message;
        try {
          this.log.append({ type: 'run_event', event: 'error', message });
        } catch (logError) {
          this.logger?.warn?.(`记录运行错误失败：${errorText(logError)}`);
        }
        this.emit('event', { type: 'error', message });
      }
    } finally {
      // 异常退出时也要把已经收到、还没到步骤边界提交的输入写入历史，避免滞留或倒序。
      if (!this.stopping && !this.stopRequested && this.pendingInputs.length > 0) {
        try {
          this.#commitPending();
        } catch (error) {
          this.logger?.warn?.(`提交待处理输入失败：${errorText(error)}`);
        }
      }
      this.lastRunStatus = status;
      try {
        this.log.append({ type: 'run_finished', runId, status });
      } catch (error) {
        this.logger?.warn?.(`记录运行结束失败：${errorText(error)}`);
      }
      this.streamId = undefined;
    }
  }

  /**
   * 依次执行一次助手消息中的工具调用并落盘结果。
   * @param {object} assistantEntry 助手消息。
   * @param {AbortSignal} signal 取消。
   * @returns {Promise<boolean>} 是否因取消而提前结束。
   */
  async #executeToolCalls(assistantEntry, signal) {
    const calls = assistantEntry.tool_calls;
    const canceledContent = [{
      type: 'text',
      text: 'The user stopped the current activity; this tool call was not executed or was interrupted. Do not assume that it took effect or that it had no effect.',
    }];
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index];
      if (signal.aborted) {
        for (let rest = index; rest < calls.length; rest += 1) {
          this.#appendToolResult(calls[rest], 'cancelled', canceledContent, { interrupted: true });
        }
        return true;
      }
      let args;
      try {
        const raw = typeof call.arguments === 'string' ? call.arguments.trim() : '';
        args = raw.length === 0 ? {} : JSON.parse(raw);
        if (args === null || typeof args !== 'object' || Array.isArray(args)) {
          throw new Error('Tool arguments must be a JSON object.');
        }
      } catch (error) {
        this.#appendToolResult(call, 'error', [{
          type: 'text',
          text: `Tool arguments are not a valid JSON object: ${errorText(error)}`,
        }]);
        continue;
      }
      let approved;
      try {
        approved = await this.requestToolApproval(call, args, signal);
      } catch (error) {
        if (signal.aborted || isAbortError(error)) {
          this.#appendToolResult(call, 'cancelled', canceledContent, { interrupted: true });
          for (let rest = index + 1; rest < calls.length; rest += 1) {
            this.#appendToolResult(calls[rest], 'cancelled', canceledContent, { interrupted: true });
          }
          return true;
        }
        throw error;
      }
      if (!approved && !signal.aborted) {
        this.#appendToolResult(call, 'rejected', [{
          type: 'text',
          text: 'The user rejected this tool call. It was not executed. Do not assume that it took effect; wait for user direction or choose another action.',
        }]);
        continue;
      }
      if (signal.aborted) {
        this.#appendToolResult(call, 'cancelled', canceledContent, { interrupted: true });
        for (let rest = index + 1; rest < calls.length; rest += 1) {
          this.#appendToolResult(calls[rest], 'cancelled', canceledContent, { interrupted: true });
        }
        return true;
      }
      let result;
      try {
        result = await this.tools.execute(call.name, args, {
          session: this,
          callId: call.id,
          signal,
        });
      } catch (error) {
        if (signal.aborted || isAbortError(error)) {
          this.#appendToolResult(call, 'cancelled', canceledContent, { interrupted: true });
          for (let rest = index + 1; rest < calls.length; rest += 1) {
            this.#appendToolResult(calls[rest], 'cancelled', canceledContent, { interrupted: true });
          }
          return true;
        }
        this.#appendToolResult(call, 'error', [{
          type: 'text',
          text: errorText(error),
        }]);
        continue;
      }
      const content = Array.isArray(result?.content) ? result.content : [];
      this.#appendToolResult(call, 'ok', content, result?.meta);
    }
    return signal.aborted;
  }

  /**
   * 追加一条工具结果。
   * @param {object} call 工具调用。
   * @param {'ok'|'error'|'cancelled'|'unknown'} status 状态。
   * @param {object[]} content 内容。
   * @param {object} [meta] 附加元数据。
   * @returns {object} 写入的记录。
   */
  #appendToolResult(call, status, content, meta) {
    return this.log.append({
      type: 'tool_result',
      callId: call.id,
      name: call.name,
      status,
      content,
      ...(meta === undefined ? {} : { meta }),
    });
  }

  /**
   * 添加用户消息。未配置模型时拒绝，不把无法处理的输入写进会话。
   * @param {string} text 用户输入。
   * @returns {object} 日志记录。
   */
  sendUserMessage(text) {
    if (this.stopping) throw new SessionError('会话正在停止，请稍后再发送。', 409);
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new SessionError('消息不能为空。', 400);
    }
    if (text.length > 32_000) throw new SessionError('消息不能超过 32000 字符。', 400);
    this.#requirePort();
    this.#usableModel();
    if (this.active) {
      const pending = this.log.appendPendingUserMessage(text);
      this.pendingInputs.push({
        id: pending.id,
        kind: 'user',
        content: pending.content,
      });
      return pending;
    }
    const entry = this.log.appendUserMessage(text);
    this.#wake();
    return entry;
  }

  /**
   * 注入来自事件、任务完成、定时器或运行状态的上下文。
   * @param {object} source 来源。
   * @param {object[]} content 内容块。
   * @param {{wake?: boolean}} [options] 是否唤醒 Agent。
   * @returns {object} 记录。
   */
  injectContext(source, content, options = {}) {
    if (this.active) {
      const pending = this.log.appendPendingContext(source, content);
      this.pendingInputs.push({
        id: pending.id,
        kind: 'context',
        wake: options.wake,
        source,
        content,
      });
      return pending;
    }
    const entry = this.log.appendContext(source, content);
    if (options.wake !== false) this.#wake();
    return entry;
  }

  /**
   * 追加不进入模型上下文的日志（主要是 Lua 输出）。
   * @param {object} fields 字段。
   * @returns {object} 记录。
   */
  appendLog(fields) {
    return this.log.append({ type: 'log', ...fields });
  }

  /** 给页面的后台任务列表。 */
  #publicJobs() {
    return [...this.jobs.values()].map((job) => ({
      id: job.id,
      name: job.name,
      startedAt: job.startedAt,
    }));
  }

  /**
   * 开始一个后台任务。任务完成后把结果作为上下文消息追加。
   * @param {string} name 工具名。
   * @param {(signal: AbortSignal, id: string) => Promise<{content?: object[], failed?: boolean}>} runner 执行器。
   * @param {{wait?: boolean}} [options] 选项。
   * @returns {{id: string, promise: Promise<void>}} 任务。
   */
  startJob(name, runner, options = {}) {
    if (this.stopping) throw new SessionError('The session is stopping; background jobs cannot be started.', 409);
    this.#requirePort();
    if (options.wait === true) {
      if (this.waitJobId !== undefined && this.jobs.has(this.waitJobId)) {
        throw new SessionError('This session already has a pending wait timer. Wait for it to finish before calling again.', 409);
      }
    }
    const id = jobIdFor(this.jobs);
    const controller = new AbortController();
    const job = {
      id,
      name,
      controller,
      startedAt: new Date().toISOString(),
      promise: undefined,
    };
    this.jobs.set(id, job);
    if (options.wait === true) this.waitJobId = id;
    this.emit('event', { type: 'jobs', jobs: this.#publicJobs() });

    job.promise = (async () => {
      let value;
      try {
        value = await runner(controller.signal, id);
      } catch (error) {
        if (controller.signal.aborted) return;
        value = {
          content: [{ type: 'text', text: `Background tool ${name} failed: ${errorText(error)}` }],
          failed: true,
        };
      } finally {
        this.jobs.delete(id);
        if (this.waitJobId === id) this.waitJobId = undefined;
        this.emit('event', { type: 'jobs', jobs: this.#publicJobs() });
      }
      if (controller.signal.aborted) return;
      const content = Array.isArray(value?.content) ? value.content : [];
      const text = contentText(content);
      const images = contentImages(content);
      const failed = value?.failed === true;
      const source = { kind: 'job', tool: name, jobId: id, ...(failed ? { failed: true } : {}) };
      this.injectContext(source, [
        {
          type: 'text',
          text: `Background tool ${name} (${id}) ${failed ? 'failed' : 'completed'}:\n\n${text}`,
        },
        ...images,
      ]);
    })();
    return job;
  }

  /**
   * 开始唯一的 wait 任务。
   * @param {number} waitMs 毫秒。
   * @returns {{id: string, promise: Promise<void>}} 任务。
   */
  startWaitJob(waitMs) {
    return this.startJob('wait', async (signal) => {
      await new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        let timer;
        const onAbort = () => {
          clearTimeout(timer);
          reject(abortError());
        };
        timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, waitMs);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return { content: [{ type: 'text', text: `Wait time elapsed (${waitMs}ms).` }] };
    }, { wait: true });
  }

  /**
   * 按 id 停止一次性 Lua。
   * @param {string} id 任务 id。
   * @returns {Promise<{stopped: boolean, reason?: 'missing'|'other', name?: string}>} 停止结果。
   */
  async stopLuaJob(id) {
    const job = this.jobs.get(id);
    if (job === undefined) return { stopped: false, reason: 'missing' };
    if (job.name !== 'mc_run_lua') return { stopped: false, reason: 'other', name: job.name };
    job.controller.abort(abortError());
    await job.promise.catch(() => {});
    return { stopped: true, name: job.name };
  }

  /**
   * 等待用户批准一次工具调用。等待期间模型步骤暂停；批准后执行，拒绝后不执行。
   * @param {object} call 工具调用。
   * @param {object} args 已解析的参数。
   * @param {AbortSignal} signal 取消。
   * @returns {Promise<boolean>} 是否允许执行。
   */
  requestToolApproval(call, args, signal) {
    if (this.pendingApproval !== undefined) {
      throw new SessionError('This session already has a tool call awaiting approval.', 409);
    }
    if (signal?.aborted) throw abortError();
    const pending = {
      callId: call.id,
      name: call.name,
      arguments: args,
      createdAt: new Date().toISOString(),
      resolve: undefined,
      reject: undefined,
      settled: false,
    };
    const promise = new Promise((resolve, reject) => {
      pending.resolve = resolve;
      pending.reject = reject;
    });
    this.pendingApproval = pending;
    const onAbort = () => {
      if (pending.settled) return;
      this.#closeApproval(pending);
      pending.settled = true;
      pending.reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    this.emit('event', { type: 'approval', approval: this.#publicApproval(pending) });
    this.#setStatus('waiting_user');
    return promise.finally(() => {
      signal?.removeEventListener('abort', onAbort);
      if (this.pendingApproval === pending) this.#closeApproval(pending);
      if (!this.stopping && this.active) this.#setStatus('running');
    });
  }

  /**
   * 关闭当前工具调用审批并通知页面。
   * @param {object} pending 审批。
   */
  #closeApproval(pending) {
    if (this.pendingApproval !== pending) return;
    this.pendingApproval = undefined;
    this.emit('event', { type: 'approval', approval: null });
  }

  /**
   * 给页面的审批数据。
   * @param {object} pending 审批。
   * @returns {object} 数据。
   */
  #publicApproval(pending) {
    return {
      callId: pending.callId,
      name: pending.name,
      arguments: pending.arguments,
      createdAt: pending.createdAt,
    };
  }

  /**
   * 批准当前等待中的工具调用。
   * @param {string} callId 工具调用 id。
   * @returns {boolean} 是否成功批准。
   */
  approveToolCall(callId) {
    const pending = this.pendingApproval;
    if (pending === undefined) throw new SessionError('当前没有待批准的工具调用。', 409);
    if (pending.callId !== callId) throw new SessionError('工具调用审批已经失效或 id 不匹配。', 409);
    this.#closeApproval(pending);
    pending.settled = true;
    pending.resolve(true);
    return true;
  }

  /**
   * 拒绝当前等待中的工具调用；调用不会执行，模型会收到拒绝结果。
   * @param {string} callId 工具调用 id。
   * @returns {boolean} 是否成功拒绝。
   */
  rejectToolCall(callId) {
    const pending = this.pendingApproval;
    if (pending === undefined) throw new SessionError('当前没有待批准的工具调用。', 409);
    if (pending.callId !== callId) throw new SessionError('工具调用审批已经失效或 id 不匹配。', 409);
    this.#closeApproval(pending);
    pending.settled = true;
    pending.resolve(false);
    return true;
  }

  /**
   * 等待用户回答一批问题。运行在回答或取消前保持等待。
   * @param {string} callId 工具调用 id，也是页面的提问 id。
   * @param {object[]} questions 已归一化的问题。
   * @param {AbortSignal} signal 取消。
   * @returns {Promise<object[]>} 作为工具结果的 content。
   */
  askUser(callId, questions, signal) {
    if (this.pendingQuestion !== undefined) {
      throw new SessionError('This session already has a question awaiting an answer.', 409);
    }
    if (signal?.aborted) throw abortError();
    const pending = {
      callId,
      createdAt: new Date().toISOString(),
      questions,
      resolve: undefined,
      reject: undefined,
      settled: false,
    };
    const promise = new Promise((resolve, reject) => {
      pending.resolve = resolve;
      pending.reject = reject;
    });
    this.pendingQuestion = pending;
    const onAbort = () => {
      if (pending.settled) return;
      this.#closeQuestion(pending);
      pending.settled = true;
      pending.reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    this.emit('event', { type: 'question', question: this.#publicQuestion(pending) });
    this.#setStatus('waiting_user');
    return promise.finally(() => {
      signal?.removeEventListener('abort', onAbort);
      if (this.pendingQuestion === pending) this.#closeQuestion(pending);
      if (!this.stopping && this.active) this.#setStatus('running');
    });
  }

  /**
   * 关闭当前提问并通知页面。
   * @param {object} pending 问题。
   */
  #closeQuestion(pending) {
    if (this.pendingQuestion !== pending) return;
    this.pendingQuestion = undefined;
    this.emit('event', { type: 'question', question: null });
  }

  /**
   * 给页面的提问数据，不含 resolve/reject。
   * @param {object} pending 问题。
   * @returns {object} 数据。
   */
  #publicQuestion(pending) {
    return {
      callId: pending.callId,
      createdAt: pending.createdAt,
      questions: pending.questions,
    };
  }

  /**
   * 提交网页上的回答。
   * @param {string} callId 提问 id。
   * @param {unknown} rawAnswers 回答数组。
   * @returns {boolean} 是否成功提交。
   */
  answerQuestion(callId, rawAnswers) {
    const pending = this.pendingQuestion;
    if (pending === undefined) throw new SessionError('当前没有待回答的提问。', 409);
    if (pending.callId !== callId) throw new SessionError('提问已经失效或 id 不匹配。', 409);
    const answers = normalizeAnswers(pending.questions, rawAnswers);
    this.#closeQuestion(pending);
    pending.settled = true;
    pending.resolve([{
      type: 'text',
      text: JSON.stringify({ answers }),
    }]);
    return true;
  }

  /**
   * 取消网页上的提问；工具结果会变成错误，模型可继续处理别的选择。
   * @param {string} callId 提问 id。
   * @returns {boolean} 是否成功取消。
   */
  cancelQuestion(callId) {
    const pending = this.pendingQuestion;
    if (pending === undefined) throw new SessionError('当前没有待回答的提问。', 409);
    if (pending.callId !== callId) throw new SessionError('提问已经失效或 id 不匹配。', 409);
    this.#closeQuestion(pending);
    pending.settled = true;
    pending.reject(new QuestionCanceledError());
    return true;
  }

  /**
   * 停止当前会话的活动：模型请求、工具、后台任务、定时器、事件订阅和待回答提问。
   * 不删除会话。日志保留。
   * @returns {Promise<boolean>} 是否确实停止了活动。
   */
  async stop(reason = '用户停止') {
    if (this.stopping) return false;
    const hadRun = this.active;
    const hadJobs = this.jobs.size > 0;
    const hadQuestion = this.pendingQuestion !== undefined;
    const hadApproval = this.pendingApproval !== undefined;
    const hadSubscription = this.eventHub.status(this.id).status === 'active';
    if (!hadRun && !hadJobs && !hadQuestion && !hadApproval && !hadSubscription && !this.continuousMode) return false;

    this.stopping = true;
    this.stopRequested = true;
    this.setContinuousMode(false);
    this.abortController?.abort(abortError());
    if (this.pendingQuestion !== undefined) {
      const pending = this.pendingQuestion;
      this.#closeQuestion(pending);
      pending.settled = true;
      pending.reject(abortError());
    }
    if (this.pendingApproval !== undefined) {
      const pending = this.pendingApproval;
      this.#closeApproval(pending);
      pending.settled = true;
      pending.reject(abortError());
    }
    const jobs = [...this.jobs.values()];
    for (const job of jobs) job.controller.abort(abortError());
    await Promise.allSettled(jobs.map((job) => job.promise));
    await this.eventHub.stopSession(this.id, reason, false);
    if (this.activePromise !== undefined) await this.activePromise.catch(() => {});
    this.#settlePendingOnStop(reason);

    const isUserStop = reason === '用户停止';
    this.log.appendContext(
      { kind: 'runtime', event: 'stopped', reason },
      [{
        type: 'text',
        text: isUserStop
          ? 'The user stopped the current session activity. Ongoing model requests, background jobs, timers, event subscriptions, pending tool approvals, and pending questions have been stopped. Game actions that already occurred will not be undone. Send a new message to continue; event subscriptions must be re-established.'
          : `The application is shutting down (${reason === '服务关闭' ? 'service shutdown' : reason}), and current session activity has stopped. Unfinished model requests, background jobs, timers, event subscriptions, pending tool approvals, and pending questions will not be restored. Game actions that already occurred will not be undone.`,
      }],
    );
    this.lastError = undefined;
    this.stopRequested = false;
    this.stopping = false;
    this.streamId = undefined;
    this.#setStatus('idle');
    return true;
  }

  /**
   * 当前运行快照。会话文件仍是权威记录。
   * @returns {object} 快照。
   */
  snapshot() {
    const subscription = this.eventHub.status(this.id);
    const status = this.pendingQuestion !== undefined || this.pendingApproval !== undefined
      ? 'waiting_user'
      : this.active
        ? 'running'
        : this.status === 'error'
          ? 'error'
          : 'idle';
    return {
      ...this.log.summary(),
      mcPort: this.mcPort,
      eventPort: this.eventPort,
      portReady: this.portReady,
      systemPrompt: this.log.header.systemPrompt,
      imagePolicy: this.log.header.imagePolicy === true,
      entries: this.log.entries,
      status,
      running: this.active,
      continuousMode: this.continuousMode,
      model: this.#modelInfo(),
      question: this.pendingQuestion === undefined ? null : this.#publicQuestion(this.pendingQuestion),
      approval: this.pendingApproval === undefined ? null : this.#publicApproval(this.pendingApproval),
      jobs: this.#publicJobs(),
      subscription: subscription.status === 'active' ? subscription : null,
      eventListener: this.eventHub.listenerStatus(),
    };
  }

  /**
   * 设置事件订阅摘要，供页面状态显示。
   * @param {object | undefined} summary 摘要。
   */
  setSubscription(summary) {
    this.subscription = summary;
    const current = this.eventHub.status(this.id);
    this.emit('event', {
      type: 'subscription',
      subscription: current.status === 'active' ? current : null,
    });
  }

  /** 清除事件订阅摘要。 */
  clearSubscription() {
    this.subscription = undefined;
    this.emit('event', { type: 'subscription', subscription: null });
  }

  /** 关闭事件监听；由服务关闭时调用。 */
  async dispose(reason = '服务关闭') {
    await this.stop(reason);
    this.log.off('append', this.onLogAppend);
  }
}
