// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

/**
 * 取出非负整数 token 计数。
 * @param {unknown} value 原始值。
 * @returns {number | undefined} 合法计数。
 */
function tokenCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * 归一化提供方返回的 token 用量。保留 prompt/completion/total 三个计数，
 * 同时兼容 OpenAI Chat Completions 的 snake_case 与常见的 input/output 字段。
 * @param {unknown} raw 原始 usage 对象。
 * @returns {{promptTokens?: number, completionTokens?: number, totalTokens?: number} | undefined} 归一化用量。
 */
export function normalizeTokenUsage(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rawPrompt = tokenCount(raw.prompt_tokens);
  const rawInput = tokenCount(raw.input_tokens);
  let promptTokens = rawPrompt
    ?? rawInput
    ?? tokenCount(raw.promptTokens)
    ?? tokenCount(raw.inputTokens);
  const completionTokens = tokenCount(raw.completion_tokens)
    ?? tokenCount(raw.output_tokens)
    ?? tokenCount(raw.completionTokens)
    ?? tokenCount(raw.outputTokens);
  const totalTokens = tokenCount(raw.total_tokens) ?? tokenCount(raw.totalTokens);
  // Anthropic 风格的 input_tokens 不含缓存读写，需要相加；OpenAI 的 prompt_tokens 已包含缓存。
  if (rawPrompt === undefined && rawInput !== undefined && promptTokens !== undefined) {
    promptTokens += (tokenCount(raw.cache_read_input_tokens) ?? 0)
      + (tokenCount(raw.cache_creation_input_tokens) ?? 0);
  }
  const total = totalTokens
    ?? (promptTokens !== undefined && completionTokens !== undefined
      ? promptTokens + completionTokens
      : undefined);
  if (promptTokens === undefined && completionTokens === undefined && total === undefined) {
    return undefined;
  }
  return {
    ...(promptTokens === undefined ? {} : { promptTokens }),
    ...(completionTokens === undefined ? {} : { completionTokens }),
    ...(total === undefined ? {} : { totalTokens: total }),
  };
}

/**
 * 取最近一条带用量记录的助手消息的输入 token 数，作为当前上下文用量。
 * 没有提供方用量（旧会话或提供方未返回 usage）时返回 null。
 * @param {object[]} entries 会话日志记录。
 * @returns {number | null} 当前上下文 token 数。
 */
export function contextTokensFromEntries(entries) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== 'assistant_message') continue;
    const tokens = tokenCount(entry.usage?.promptTokens);
    if (tokens !== undefined) return tokens;
  }
  return null;
}
