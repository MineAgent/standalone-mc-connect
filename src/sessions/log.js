// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { contextTokensFromEntries } from '../llm/usage.js';

const FORMAT_VERSION = 1;
const HEADER_TYPE = 'session';
const IMAGE_TYPES = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
]);

/**
 * 从 PNG 的 IHDR 读取尺寸，便于页面显示和日志说明。
 * @param {Buffer} buffer 图片字节。
 * @param {string} mediaType MIME 类型。
 * @returns {{width?: number, height?: number}} 尺寸。
 */
function imageSize(buffer, mediaType) {
  if (mediaType === 'image/png' && buffer.length >= 24) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (mediaType === 'image/jpeg' && buffer.length > 4) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1];
      const length = buffer.readUInt16BE(offset + 2);
      if (
        (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3)
        && offset + 8 < buffer.length
      ) {
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        };
      }
      if (length < 2) break;
      offset += 2 + length;
    }
  }
  return {};
}

/**
 * 完整字符串转成一行安全的 JSONL。
 * @param {object} value 记录。
 * @returns {string} 带换行的一行。
 */
function jsonLine(value) {
  return `${JSON.stringify(value)}\n`;
}

/**
 * 持久化会话。一个 `.jsonl` 文件同时是模型历史来源和会话日志。
 */
export class SessionLog extends EventEmitter {
  /**
   * @param {object} options 构造参数。
   * @param {string} options.dir 会话目录。
   * @param {string} options.file 会话 JSONL 文件。
   * @param {object} options.header 会话头。
   * @param {object[]} options.entries 已读出的记录。
   * @param {number} [options.repaired] 启动修复补记的数量。
   */
  constructor({ dir, file, header, entries, repaired = 0 }) {
    super();
    this.dir = dir;
    this.file = file;
    this.assetsDir = join(dir, 'assets');
    this.header = header;
    this.entries = entries;
    this.nextSeq = entries.reduce((max, entry) => Math.max(max, Number(entry.seq) || 0), 0) + 1;
    this.title = typeof header.title === 'string' ? header.title : '';
    this.titleAuto = header.titleAuto === true;
    this.mcPort = Number.isInteger(header.mcPort) ? header.mcPort : null;
    this.eventPort = Number.isInteger(header.eventPort) ? header.eventPort : null;
    for (const entry of entries) {
      if (entry.type === 'session_renamed' && typeof entry.title === 'string') {
        this.title = entry.title;
        this.titleAuto = entry.auto === true;
      }
      if (entry.type === 'session_event_port') {
        this.eventPort = Number.isInteger(entry.eventPort) ? entry.eventPort : null;
      }
    }
    this.repaired = repaired;
  }

  /** 会话 id。 */
  get id() {
    return this.header.id;
  }

  /** 最近一条记录的 ISO 时间。 */
  get updatedAt() {
    const last = this.entries.at(-1);
    return typeof last?.at === 'string' ? last.at : this.header.createdAt;
  }

  /**
   * 新建一个会话文件。
   * @param {string} sessionsDir 会话根目录。
   * @param {object} options 创建参数。
   * @returns {SessionLog} 新会话。
   */
  static create(sessionsDir, {
    id = randomUUID(),
    title = '',
    systemPrompt,
    tools,
    imagePolicy,
    modelId,
    mcPort,
    eventPort,
    createdAt,
  } = {}) {
    if (typeof systemPrompt !== 'string' || systemPrompt.length === 0) {
      throw new Error('创建会话需要 systemPrompt');
    }
    if (!Array.isArray(tools)) throw new Error('创建会话需要工具定义快照');
    const dir = join(sessionsDir, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, 'assets'), { recursive: true, mode: 0o700 });
    const header = {
      type: HEADER_TYPE,
      version: FORMAT_VERSION,
      id,
      createdAt: createdAt ?? new Date().toISOString(),
      title,
      titleAuto: title.length === 0,
      systemPrompt,
      tools: structuredClone(tools),
      imagePolicy: imagePolicy === true,
      ...(typeof modelId === 'string' && modelId.length > 0 ? { modelId } : {}),
      ...(Number.isInteger(mcPort) ? { mcPort } : {}),
      ...(Number.isInteger(eventPort) ? { eventPort } : {}),
    };
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, jsonLine(header), { mode: 0o600 });
    return new SessionLog({ dir, file, header, entries: [] });
  }

  /**
   * 从磁盘加载一个会话并补齐被中断工具调用的明确结果。
   * 读取不修改历史；只有在文件尾缺少换行时补一个换行，避免下一条记录接在坏行后面。
   * @param {string} dir 会话目录。
   * @returns {SessionLog} 会话。
   */
  static load(dir) {
    const file = join(dir, 'session.jsonl');
    if (!existsSync(file)) throw new Error(`会话文件不存在：${file}`);
    let raw = readFileSync(file, 'utf8');
    if (raw.length > 0 && !raw.endsWith('\n')) {
      appendFileSync(file, '\n', { mode: 0o600 });
      raw += '\n';
    }
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    if (lines.length === 0) throw new Error(`会话文件为空：${file}`);

    let header;
    try {
      header = JSON.parse(lines[0]);
    } catch {
      throw new Error(`会话头不是合法 JSON：${file}`);
    }
    if (
      header?.type !== HEADER_TYPE
      || typeof header.id !== 'string'
      || typeof header.systemPrompt !== 'string'
      || !Array.isArray(header.tools)
    ) {
      throw new Error(`会话头格式不正确：${file}`);
    }

    const entries = [];
    for (const line of lines.slice(1)) {
      try {
        const entry = JSON.parse(line);
        if (entry !== null && typeof entry === 'object' && typeof entry.type === 'string') {
          entries.push(entry);
        }
      } catch {
        // 崩溃时最后一行可能只写了一半。保留它之前的全部记录，坏行不参与状态。
      }
    }

    const log = new SessionLog({ dir, file, header, entries });
    let repaired = log.repairInterruptedCalls();
    // 进程在提交步骤边界前退出时，已收到的待提交输入仍按原顺序补成正式消息。
    repaired += log.repairPendingInputs();
    log.repairInterruptedRuns();
    log.repairLostRuntime();
    log.repaired = repaired;
    return log;
  }

  /**
   * 把上次进程退出时尚未提交的待处理输入补成正式消息，避免丢失。
   * 已提交或已因停止而丢弃的 pending_input 不重复处理。
   * @returns {number} 补记数量。
   */
  repairPendingInputs() {
    const resolved = new Set();
    for (const entry of this.entries) {
      if (entry.type === 'pending_input' && typeof entry.id === 'string') continue;
      if (typeof entry.pendingId === 'string') resolved.add(entry.pendingId);
      if (entry.type === 'pending_discarded' && Array.isArray(entry.pendingIds)) {
        for (const id of entry.pendingIds) if (typeof id === 'string') resolved.add(id);
      }
    }
    let repaired = 0;
    for (const entry of [...this.entries]) {
      if (entry.type !== 'pending_input' || typeof entry.id !== 'string' || resolved.has(entry.id)) continue;
      const content = Array.isArray(entry.content) ? entry.content : [];
      if (entry.kind === 'user') {
        const text = content
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n');
        this.appendUserMessage(text, { pendingId: entry.id });
      } else if (entry.kind === 'context') {
        this.appendContext(entry.source ?? { kind: 'unknown' }, content, { pendingId: entry.id });
      } else {
        continue;
      }
      resolved.add(entry.id);
      repaired += 1;
    }
    return repaired;
  }

  /**
   * 给没有结果的工具调用补一条“结果未知”，让后续模型请求仍然合法。
   * 只追加，不重写已有记录。
   * @returns {number} 补记数量。
   */
  repairInterruptedCalls() {
    const results = new Set();
    for (const entry of this.entries) {
      if (entry.type === 'tool_result' && typeof entry.callId === 'string') {
        results.add(entry.callId);
      }
    }
    let repaired = 0;
    for (const entry of [...this.entries]) {
      if (entry.type !== 'assistant_message' || !Array.isArray(entry.tool_calls)) continue;
      for (const call of entry.tool_calls) {
        if (typeof call?.id !== 'string' || results.has(call.id)) continue;
        this.append({
          type: 'tool_result',
          callId: call.id,
          name: call.name,
          status: 'unknown',
          content: [{
            type: 'text',
            text: 'The service was interrupted before the tool returned. It is unknown whether this action was executed. Do not assume it did not happen, and do not automatically retry actions with side effects.',
          }],
          meta: { recovered: true },
        });
        results.add(call.id);
        repaired += 1;
      }
    }
    return repaired;
  }

  /**
   * 上次进程退出时如果有一个运行开始却没有结束，补上中断标记。
   * 只追加记录，不自动重新请求模型。
   * @returns {number} 补记数量。
   */
  repairInterruptedRuns() {
    let openRun;
    for (const entry of this.entries) {
      if (entry.type === 'run_started' && typeof entry.runId === 'string') openRun = entry;
      if (entry.type === 'run_finished' && entry.runId === openRun?.runId) openRun = undefined;
    }
    if (openRun === undefined) return 0;
    this.append({
      type: 'run_event',
      event: 'interrupted',
      message: '服务在这个运行结束前退出。模型请求、工具任务、定时器、事件订阅和待回答问题都不会自动恢复；需要时继续对话或重新订阅。',
      runId: openRun.runId,
    });
    this.append({ type: 'run_finished', runId: openRun.runId, status: 'interrupted' });
    return 1;
  }

  /**
   * 重启后，把上次未结束的后台任务和事件订阅标成丢失。
   * 只补一条上下文说明，不唤醒模型；正常停止留下的 runtime 记录会清空状态，
   * 所以不会重复补记。
   * @returns {number} 补记的上下文条数。
   */
  repairLostRuntime() {
    const jobs = new Map();
    let subscription;
    for (const entry of this.entries) {
      if (entry.type === 'tool_result') {
        if (entry.meta?.async === true && typeof entry.meta.jobId === 'string') {
          jobs.set(entry.meta.jobId, entry.meta.tool ?? entry.name ?? 'unknown');
        }
        if (entry.meta?.action === 'start' && entry.meta?.status === 'subscribed') {
          subscription = entry.meta.subscription_id ?? 'unknown';
        }
        if (entry.meta?.action === 'stop') subscription = undefined;
      } else if (entry.type === 'context_message') {
        if (entry.source?.kind === 'job' && typeof entry.source.jobId === 'string') {
          jobs.delete(entry.source.jobId);
        }
        if (entry.source?.kind === 'mc-event-ended') subscription = undefined;
        if (entry.source?.kind === 'runtime' && ['stopped', 'restarted'].includes(entry.source.event)) {
          jobs.clear();
          subscription = undefined;
        }
      }
    }
    if (jobs.size === 0 && subscription === undefined) return 0;
    const lost = [];
    if (subscription !== undefined) lost.push(`event subscription ${subscription}`);
    for (const [id, tool] of jobs) lost.push(`${tool} background job ${id}`);
    this.append({
      type: 'context_message',
      id: randomUUID(),
      source: { kind: 'runtime', event: 'restarted' },
      content: [{
        type: 'text',
        text: `Some activities were still unfinished before the service restarted: ${lost.join(', ')}. They will not be restored or produce further results. Subscribe to events again or make new tool calls as needed.`,
      }],
    });
    return 1;
  }

  /**
   * 追加一条记录，同步写入并 fsync，确保“已记账”早于后续游戏动作。
   * @param {object} record 记录，可包含 at；seq 和缺少的 at 由这里补。
   * @param {{ emit?: boolean }} [options] 是否广播。
   * @returns {object} 写入的完整记录。
   */
  append(record, options = {}) {
    if (record === null || typeof record !== 'object' || typeof record.type !== 'string') {
      throw new Error('会话记录必须有 type');
    }
    const entry = {
      ...record,
      seq: this.nextSeq,
      at: typeof record.at === 'string' ? record.at : new Date().toISOString(),
    };
    const line = jsonLine(entry);
    const fd = openSync(this.file, 'a', 0o600);
    try {
      writeSync(fd, line, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.nextSeq += 1;
    this.entries.push(entry);
    if (entry.type === 'session_renamed') {
      this.title = typeof entry.title === 'string' ? entry.title : this.title;
      this.titleAuto = entry.auto === true;
    }
    if (entry.type === 'session_event_port') {
      this.eventPort = Number.isInteger(entry.eventPort) ? entry.eventPort : null;
    }
    if (options.emit !== false) this.emit('append', entry);
    return entry;
  }

  /**
   * 用户消息落盘。首条用户消息在没有指定标题时生成一个纯文本短标题。
   * @param {string} text 文本。
   * @param {{pendingId?: string}} [options] 由待提交输入提交时关联的原记录 id。
   * @returns {object} 记录。
   */
  appendUserMessage(text, options = {}) {
    if (this.titleAuto && this.title.length === 0) {
      const clean = text.replace(/\s+/g, ' ').trim().slice(0, 28);
      this.append({ type: 'session_renamed', title: clean || '新会话', auto: true });
    }
    return this.append({
      type: 'user_message',
      id: randomUUID(),
      ...(typeof options.pendingId === 'string' ? { pendingId: options.pendingId } : {}),
      content: [{ type: 'text', text }],
    });
  }

  /**
   * 记录一条运行中收到的用户消息，等待当前步骤结束后正式提交。
   * @param {string} text 文本。
   * @returns {object} 记录。
   */
  appendPendingUserMessage(text) {
    return this.append({
      type: 'pending_input',
      id: randomUUID(),
      kind: 'user',
      content: [{ type: 'text', text }],
    });
  }

  /**
   * 记录一条运行中收到的上下文，等待当前步骤结束后正式注入。
   * @param {object} source 来源说明。
   * @param {object[]} content 内容块。
   * @returns {object} 记录。
   */
  appendPendingContext(source, content) {
    return this.append({
      type: 'pending_input',
      id: randomUUID(),
      kind: 'context',
      source,
      content,
    });
  }

  /**
   * 记录被停止操作丢弃的待提交输入，避免重启恢复时重新提交。
   * @param {string[]} pendingIds 被丢弃的待提交记录 id。
   * @param {string} reason 原因。
   * @returns {object} 记录。
   */
  appendPendingDiscarded(pendingIds, reason) {
    return this.append({
      type: 'pending_discarded',
      pendingIds,
      reason,
    });
  }

  /**
   * 注入一条由事件、异步结果或运行状态产生的上下文消息。
   * @param {object} source 来源说明。
   * @param {object[]} content 内容块。
   * @param {{pendingId?: string}} [options] 由待提交输入提交时关联的原记录 id。
   * @returns {object} 记录。
   */
  appendContext(source, content, options = {}) {
    return this.append({
      type: 'context_message',
      id: randomUUID(),
      ...(typeof options.pendingId === 'string' ? { pendingId: options.pendingId } : {}),
      source,
      content,
    });
  }

  /**
   * 重命名会话，追加记录，不修改头或旧行。
   * @param {string} title 新标题。
   * @returns {object} 记录。
   */
  rename(title) {
    const trimmed = title.replace(/\s+/g, ' ').trim();
    if (trimmed.length === 0) {
      const error = new Error('标题不能为空');
      error.status = 400;
      throw error;
    }
    return this.append({ type: 'session_renamed', title: trimmed.slice(0, 80), auto: false });
  }

  /**
   * 修改事件接收端口并追加记录；不重写会话头或旧记录。
   * @param {number | null} port 新端口；null 表示释放。
   * @returns {object} 追加的记录。
   */
  setEventPort(port) {
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
      throw new Error('事件端口必须是 1–65535 的整数或 null');
    }
    return this.append({ type: 'session_event_port', eventPort: port });
  }

  /**
   * 把图片写入会话目录，返回稳定引用。
   * @param {Buffer} data 图片字节。
   * @param {string} mediaType MIME。
   * @returns {{type: 'image', assetId: string, mimeType: string, bytes: number, width?: number, height?: number}} 图片块。
   */
  saveImage(data, mediaType) {
    const ext = IMAGE_TYPES.get(mediaType.toLowerCase());
    if (ext === undefined) throw new Error(`Unsupported image type: ${mediaType}`);
    mkdirSync(this.assetsDir, { recursive: true, mode: 0o700 });
    const assetId = `${randomUUID()}.${ext}`;
    const file = join(this.assetsDir, assetId);
    writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
    return {
      type: 'image',
      assetId,
      mimeType: mediaType.toLowerCase(),
      bytes: data.length,
      ...imageSize(data, mediaType.toLowerCase()),
    };
  }

  /**
   * 读取图片字节；目前只允许本会话目录中由程序生成的安全文件名。
   * @param {string} assetId 资源文件名。
   * @returns {{data: Buffer, mimeType: string} | undefined} 图片。
   */
  readImage(assetId) {
    if (!/^[0-9a-f-]{36}\.(png|jpg|jpeg|webp|gif)$/.test(assetId)) return undefined;
    const file = join(this.assetsDir, assetId);
    if (!existsSync(file)) return undefined;
    const ext = assetId.split('.').at(-1).toLowerCase();
    const mimeType = ext === 'jpg' || ext === 'jpeg'
      ? 'image/jpeg'
      : ext === 'png'
        ? 'image/png'
        : ext === 'webp'
          ? 'image/webp'
          : 'image/gif';
    return { data: readFileSync(file), mimeType };
  }

  /** 原始 JSONL 文件内容，用于“查看会话日志”。 */
  rawText() {
    return readFileSync(this.file, 'utf8');
  }

  /** 供列表使用的摘要。 */
  summary() {
    return {
      id: this.id,
      title: this.title || '新会话',
      createdAt: this.header.createdAt,
      updatedAt: this.updatedAt,
      entryCount: this.entries.length,
      contextTokens: contextTokensFromEntries(this.entries),
      imagePolicy: this.header.imagePolicy === true,
      ...(typeof this.header.modelId === 'string' ? { modelId: this.header.modelId } : {}),
      mcPort: this.mcPort,
      eventPort: this.eventPort,
    };
  }
}

/**
 * 加载会话目录。
 * @param {string} sessionsDir 根目录。
 * @param {{ logger?: object }} [options] 日志。
 * @returns {{ logs: SessionLog[], errors: {dir: string, message: string}[] }} 结果。
 */
export function loadSessionLogs(sessionsDir, options = {}) {
  const logs = [];
  const errors = [];
  if (!existsSync(sessionsDir)) return { logs, errors };
  for (const name of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!name.isDirectory()) continue;
    const dir = join(sessionsDir, name.name);
    try {
      logs.push(SessionLog.load(dir));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ dir, message });
      options.logger?.warn?.(`无法加载会话 ${name.name}: ${message}`);
    }
  }
  logs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { logs, errors };
}
