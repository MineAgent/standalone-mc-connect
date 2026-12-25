// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

/**
 * 参数校验错误；会作为工具错误交给模型。
 */
export class QuestionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QuestionError';
  }
}

/**
 * 校验并归一化模型提交的问题。
 * @param {unknown} questions 输入。
 * @returns {{id:string, question:string, header?:string, options?:{label:string, description?:string}[], multi_select?:boolean}[]} 问题。
 */
export function normalizeQuestions(questions) {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new QuestionError('questions must be a non-empty array.');
  }
  if (questions.length > 20) throw new QuestionError('At most 20 questions may be asked at once.');
  const ids = new Set();
  const result = [];
  for (const item of questions) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new QuestionError('Each question must be an object.');
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const question = typeof item.question === 'string' ? item.question.trim() : '';
    if (id.length === 0 || id.length > 100) throw new QuestionError('Question id must be a non-empty string of at most 100 characters.');
    if (ids.has(id)) throw new QuestionError(`Duplicate question id: ${id}`);
    ids.add(id);
    if (question.length === 0 || question.length > 2_000) {
      throw new QuestionError(`The question field for ${id} must not be empty or exceed 2000 characters.`);
    }
    const normalized = { id, question };
    if (item.header !== undefined) {
      if (typeof item.header !== 'string' || item.header.length > 100) {
        throw new QuestionError(`The header for question ${id} must be a string of at most 100 characters.`);
      }
      normalized.header = item.header;
    }
    if (item.multi_select !== undefined) {
      if (typeof item.multi_select !== 'boolean') {
        throw new QuestionError(`The multi_select field for question ${id} must be a boolean.`);
      }
      normalized.multi_select = item.multi_select;
    }
    if (item.options !== undefined) {
      if (!Array.isArray(item.options) || item.options.length === 0) {
        throw new QuestionError(`The options for question ${id} must be a non-empty array.`);
      }
      if (item.options.length > 50) throw new QuestionError(`Question ${id} must have at most 50 options.`);
      const labels = new Set();
      normalized.options = item.options.map((option) => {
        if (option === null || typeof option !== 'object' || Array.isArray(option)) {
          throw new QuestionError(`Each option for question ${id} must be an object.`);
        }
        const label = typeof option.label === 'string' ? option.label.trim() : '';
        if (label.length === 0 || label.length > 200) {
          throw new QuestionError(`Option labels for question ${id} must not be empty or exceed 200 characters.`);
        }
        if (labels.has(label)) throw new QuestionError(`Duplicate option label for question ${id}: ${label}`);
        labels.add(label);
        const out = { label };
        if (option.description !== undefined) {
          if (typeof option.description !== 'string' || option.description.length > 500) {
            throw new QuestionError(`Option descriptions for question ${id} must be strings of at most 500 characters.`);
          }
          out.description = option.description;
        }
        return out;
      });
    }
    result.push(normalized);
  }
  return result;
}

/**
 * 校验网页提交的回答。
 * @param {object[]} questions 已归一化的问题。
 * @param {unknown} answers 回答数组。
 * @returns {{id:string, selected:string[], custom?:string}[]} 归一化回答。
 */
export function normalizeAnswers(questions, answers) {
  if (!Array.isArray(answers)) throw new QuestionError('answers 必须是数组。');
  const byId = new Map();
  for (const answer of answers) {
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
      throw new QuestionError('每个回答必须是对象。');
    }
    const id = typeof answer.id === 'string' ? answer.id : '';
    if (byId.has(id)) throw new QuestionError(`回答 id 重复：${id}`);
    byId.set(id, answer);
  }
  const result = [];
  for (const question of questions) {
    const answer = byId.get(question.id);
    if (answer === undefined) {
      throw new QuestionError(`缺少问题 ${question.id} 的回答（跳过也要提交空 selected）。`);
    }
    const selected = answer.selected === undefined ? [] : answer.selected;
    if (!Array.isArray(selected) || selected.some((value) => typeof value !== 'string')) {
      throw new QuestionError(`问题 ${question.id} 的 selected 必须是字符串数组。`);
    }
    if (selected.length > 50) throw new QuestionError(`问题 ${question.id} 选择了过多项。`);
    if (!question.multi_select && selected.length > 1) {
      throw new QuestionError(`问题 ${question.id} 不是多选，selected 最多一项。`);
    }
    if (selected.length > 0) {
      if (question.options === undefined) {
        throw new QuestionError(`问题 ${question.id} 没有提供选项，不能用 selected。`);
      }
      const allowed = new Set(question.options.map((option) => option.label));
      for (const value of selected) {
        if (!allowed.has(value)) throw new QuestionError(`问题 ${question.id} 的 selected 包含未知选项：${value}`);
      }
    }
    const custom = answer.custom === undefined
      ? undefined
      : typeof answer.custom === 'string'
        ? answer.custom.trim()
        : null;
    if (custom === null) throw new QuestionError(`问题 ${question.id} 的 custom 必须是字符串。`);
    if (custom !== undefined && custom.length > 4_000) {
      throw new QuestionError(`问题 ${question.id} 的 custom 不能超过 4000 字符。`);
    }
    result.push({ id: question.id, selected: [...selected], ...(custom ? { custom } : {}) });
  }
  const known = new Set(questions.map((question) => question.id));
  for (const id of byId.keys()) {
    if (!known.has(id)) throw new QuestionError(`未知的问题 id：${id}`);
  }
  return result;
}
