// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_PROMPT_NAME, SYSTEM_PROMPT } from './agent/prompt.js';

const FORMAT_VERSION = 4;

const DEFAULT_MODEL = Object.freeze({
  id: 'default',
  name: 'DeepSeek Flash',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  apiKey: '',
  supportsImages: false,
  reasoningEffort: '',
});

/**
 * 用户填写不合法或找不到模型时的设置错误。
 */
export class SettingsError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'SettingsError';
    this.status = status;
  }
}

/**
 * 规范化模型接口根地址：去掉末尾斜杠。
 * @param {unknown} value 输入值。
 * @returns {string} 规范化地址。
 */
export function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SettingsError('接口地址不能为空');
  }
  const trimmed = value.trim().replace(/\/+$/, '');
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new SettingsError('接口地址不是合法 URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SettingsError('接口地址只支持 http/https');
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new SettingsError('接口地址不能带查询参数或锚点');
  }
  return trimmed;
}

/**
 * 复制一个模型配置，避免调用方修改 Settings 内部状态。
 * @param {object} profile 模型配置。
 * @returns {object} 副本。
 */
function cloneProfile(profile) {
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl,
    model: profile.model,
    apiKey: profile.apiKey,
    supportsImages: profile.supportsImages === true,
    reasoningEffort: profile.reasoningEffort ?? '',
  };
}

/**
 * 复制一个预设 prompt。
 * @param {object} prompt 预设。
 * @returns {object} 副本。
 */
function clonePrompt(prompt) {
  return {
    id: prompt.id,
    name: prompt.name,
    content: prompt.content,
  };
}

/**
 * 一个新的设置默认值：有一个还没填 Key 的 DeepSeek 模型，还没有预设 prompt。
 * @returns {object} 默认值。
 */
function defaultValue() {
  return {
    version: FORMAT_VERSION,
    models: [cloneProfile(DEFAULT_MODEL)],
    prompts: [],
    eventDeliveryEnabled: true,
  };
}

/**
 * 校验一个模型配置的单个字段。
 * @param {object} input 输入。
 * @param {string} field 字段。
 * @param {string} fallback 缺失时使用的值。
 * @param {string} [label] 给用户看的字段名。
 * @returns {string} 文本。
 */
function textField(input, field, fallback, label = field) {
  const value = input[field] === undefined ? fallback : input[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SettingsError(`${label}不能为空`);
  }
  const trimmed = value.trim();
  if (trimmed.length > 1_000) throw new SettingsError(`${label}过长`);
  return trimmed;
}

/**
 * 把用户输入归一化成完整模型配置。
 * @param {object} input 输入。
 * @param {object} [existing] 编辑时的旧配置。
 * @returns {object} 完整配置（不含新 id）。
 */
function normalizeProfileInput(input, existing) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new SettingsError('模型设置必须是对象');
  }
  const name = textField(input, 'name', existing?.name, '模型显示名称');
  if (name.length > 80) throw new SettingsError('模型显示名称不能超过 80 字符');
  const baseUrl = normalizeBaseUrl(
    Object.hasOwn(input, 'baseUrl') ? input.baseUrl : existing?.baseUrl,
  );
  const model = textField(input, 'model', existing?.model, '模型名称');
  const apiKeyValue = Object.hasOwn(input, 'apiKey') ? input.apiKey : existing?.apiKey;
  if (apiKeyValue !== undefined && typeof apiKeyValue !== 'string') {
    throw new SettingsError('apiKey 必须是字符串');
  }
  const supportsImages = Object.hasOwn(input, 'supportsImages')
    ? input.supportsImages
    : existing?.supportsImages;
  if (supportsImages !== undefined && typeof supportsImages !== 'boolean') {
    throw new SettingsError('supportsImages 必须是布尔值');
  }
  const reasoningEffortValue = Object.hasOwn(input, 'reasoningEffort')
    ? input.reasoningEffort
    : existing?.reasoningEffort;
  if (reasoningEffortValue !== undefined && reasoningEffortValue !== null
    && typeof reasoningEffortValue !== 'string') {
    throw new SettingsError('reasoningEffort 必须是字符串');
  }
  const reasoningEffort = typeof reasoningEffortValue === 'string'
    ? reasoningEffortValue.trim().toLowerCase()
    : '';
  if (reasoningEffort.length > 32 || (reasoningEffort.length > 0 && !/^[a-z0-9][a-z0-9_-]*$/.test(reasoningEffort))) {
    throw new SettingsError('reasoningEffort 只能包含字母、数字、下划线和连字符，最长 32 字符');
  }
  return {
    name,
    baseUrl,
    model,
    apiKey: typeof apiKeyValue === 'string' ? apiKeyValue.trim() : '',
    supportsImages: supportsImages === true,
    reasoningEffort,
  };
}

/**
 * 把用户输入归一化成预设 prompt。
 * @param {object} input 输入。
 * @param {object} [existing] 编辑时的旧预设。
 * @returns {{name: string, content: string}} 完整预设（不含 id）。
 */
function normalizePromptInput(input, existing) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new SettingsError('预设 prompt 必须是对象');
  }
  const name = textField(input, 'name', existing?.name, '预设名称');
  if (name.length > 80) throw new SettingsError('预设名称不能超过 80 字符');
  const content = Object.hasOwn(input, 'content') ? input.content : existing?.content;
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new SettingsError('预设 prompt 内容不能为空');
  }
  if (content.length > 100_000) throw new SettingsError('预设 prompt 内容过长');
  return { name, content };
}

/**
 * 读取设置文件里的预设 prompt 列表，跳过损坏的单项。
 * @param {unknown} raw 原始列表。
 * @returns {object[]} 有效预设。
 */
function parsePrompts(raw) {
  if (!Array.isArray(raw)) return [];
  const prompts = [];
  const ids = new Set();
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    if (typeof item.id !== 'string' || item.id.length === 0 || ids.has(item.id)) continue;
    try {
      prompts.push({ id: item.id, ...normalizePromptInput(item, undefined) });
      ids.add(item.id);
    } catch {
      // 忽略损坏的单个预设，其它预设仍然可用。
    }
  }
  return prompts;
}

/**
 * 面向浏览器的模型信息，绝不包含 API Key。
 * @param {object} profile 模型配置。
 * @returns {object} 公开信息。
 */
function publicModel(profile) {
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl,
    model: profile.model,
    supportsImages: profile.supportsImages === true,
    reasoningEffort: profile.reasoningEffort ?? '',
    hasApiKey: typeof profile.apiKey === 'string' && profile.apiKey.length > 0,
    ready: typeof profile.apiKey === 'string'
      && profile.apiKey.length > 0
      && profile.baseUrl.length > 0
      && profile.model.length > 0
      && profile.name.length > 0,
  };
}

/**
 * 从旧版扁平设置迁移：旧版只有一个模型。
 * @param {object} parsed 旧 JSON。
 * @returns {object[]} 模型列表。
 */
function migrateLegacyModels(parsed) {
  let baseUrl = DEFAULT_MODEL.baseUrl;
  try {
    baseUrl = normalizeBaseUrl(parsed.baseUrl ?? DEFAULT_MODEL.baseUrl);
  } catch {
    // 旧文件损坏时保留默认地址，但不丢掉 API Key 和模型名。
  }
  const model = typeof parsed.model === 'string' && parsed.model.trim().length > 0
    ? parsed.model.trim()
    : DEFAULT_MODEL.model;
  return [{
    id: DEFAULT_MODEL.id,
    name: model || DEFAULT_MODEL.name,
    baseUrl,
    model,
    apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
    supportsImages: parsed.supportsImages === true,
  }];
}

/**
 * 模型配置与事件投递偏好。API Key 只在服务端和本文件中出现。
 */
export class Settings {
  /**
   * @param {string} file 设置文件路径。
   */
  constructor(file) {
    this.file = file;
    this.value = defaultValue();
    this.load();
  }

  /** 从磁盘加载；旧版单模型格式会迁移成 id 为 "default" 的模型。 */
  load() {
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const eventDeliveryEnabled = parsed.eventDeliveryEnabled !== false;
      const prompts = parsePrompts(parsed.prompts);
      if (Array.isArray(parsed.models)) {
        const models = [];
        const ids = new Set();
        for (const raw of parsed.models) {
          if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
          if (typeof raw.id !== 'string' || raw.id.length === 0 || ids.has(raw.id)) continue;
          try {
            const normalized = normalizeProfileInput({
              name: raw.name ?? raw.model,
              baseUrl: raw.baseUrl,
              model: raw.model,
              apiKey: raw.apiKey,
              supportsImages: raw.supportsImages,
              reasoningEffort: raw.reasoningEffort,
            }, undefined);
            models.push({ id: raw.id, ...normalized });
            ids.add(raw.id);
          } catch {
            // 跳过无法解析的单个模型，其它模型仍然可用。
          }
        }
        this.value = { version: FORMAT_VERSION, models, prompts, eventDeliveryEnabled };
      } else {
        const models = migrateLegacyModels(parsed);
        this.value = { version: FORMAT_VERSION, models, prompts, eventDeliveryEnabled };
      }
    } catch {
      // 设置文件损坏不影响程序启动；用户下次保存会覆盖它。
    }
  }

  /** 原子写入设置文件，并尽量限制为仅当前用户可读写。 */
  save() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({
      version: FORMAT_VERSION,
      models: this.value.models,
      prompts: this.value.prompts,
      eventDeliveryEnabled: this.value.eventDeliveryEnabled,
    }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      // 某些文件系统不支持 chmod；不影响保存。
    }
  }

  /** 事件投递总开关。 */
  get eventDeliveryEnabled() {
    return this.value.eventDeliveryEnabled === true;
  }

  /**
   * 设置事件投递总开关。
   * @param {boolean} enabled 是否启用。
   * @returns {object} 公开设置。
   */
  setEventDeliveryEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new SettingsError('eventDeliveryEnabled 必须是布尔值');
    this.value.eventDeliveryEnabled = enabled;
    this.save();
    return this.publicView();
  }

  /**
   * 模型列表的公开视图，不含 API Key。
   * @returns {object[]} 模型。
   */
  listModelViews() {
    return this.value.models.map(publicModel);
  }

  /**
   * 单个模型的公开信息。
   * @param {string} id 模型 id。
   * @returns {object | undefined} 公开信息。
   */
  modelView(id) {
    const profile = this.value.models.find((item) => item.id === id);
    return profile === undefined ? undefined : publicModel(profile);
  }

  /**
   * 服务端拿完整模型配置（含 Key）；不要直接返回浏览器。
   * @param {string} id 模型 id。
   * @returns {object | undefined} 完整配置副本。
   */
  getModel(id) {
    const profile = this.value.models.find((item) => item.id === id);
    return profile === undefined ? undefined : cloneProfile(profile);
  }

  /**
   * 没有任何显式模型的旧会话使用的模型：保留迁移后的 default，否则用第一个。
   * @returns {string | undefined} 模型 id。
   */
  fallbackModelId() {
    if (this.value.models.some((item) => item.id === DEFAULT_MODEL.id)) return DEFAULT_MODEL.id;
    return this.value.models[0]?.id;
  }

  /**
   * 解析一个会话实际使用的模型。新会话记录 modelId；旧会话回退到默认模型。
   * @param {{modelId?: string}} header 会话头。
   * @returns {{ id: string | undefined, profile: object | undefined }} 解析结果。
   */
  resolveSessionModel(header) {
    const id = typeof header?.modelId === 'string' && header.modelId.length > 0
      ? header.modelId
      : this.fallbackModelId();
    return { id, profile: id === undefined ? undefined : this.getModel(id) };
  }

  /**
   * 会话是否能调用模型；错误文本会直接给用户看。
   * @param {string | undefined} id 模型 id。
   * @returns {{ profile: object, error?: undefined } | { profile?: undefined, error: string }} 结果。
   */
  usableModel(id) {
    const profile = id === undefined ? undefined : this.getModel(id);
    if (profile === undefined) {
      return { error: '这个会话选择的模型已不存在。请在设置里添加模型，或新建会话重新选择。' };
    }
    if (typeof profile.apiKey !== 'string' || profile.apiKey.length === 0) {
      return { error: `模型“${profile.name}”还没有配置 API Key。请在设置里补充后再发送消息。` };
    }
    return { profile };
  }

  /**
   * 添加一个模型。
   * @param {object} input {name, baseUrl, model, apiKey?, supportsImages?, reasoningEffort?}。
   * @returns {object} 新模型的公开信息。
   */
  addModel(input) {
    const normalized = normalizeProfileInput(input, undefined);
    let id;
    do {
      id = randomUUID();
    } while (this.value.models.some((item) => item.id === id));
    const profile = { id, ...normalized };
    this.value.models.push(profile);
    this.save();
    return publicModel(profile);
  }

  /**
   * 修改一个模型。`apiKey` 省略表示保持；空字符串表示清除。
   * @param {string} id 模型 id。
   * @param {object} patch 修改字段。
   * @returns {object} 模型的公开信息。
   */
  updateModel(id, patch) {
    const index = this.value.models.findIndex((item) => item.id === id);
    if (index === -1) throw new SettingsError('模型不存在', 404);
    const existing = this.value.models[index];
    const normalized = normalizeProfileInput(patch, existing);
    const profile = { id, ...normalized };
    this.value.models[index] = profile;
    this.save();
    return publicModel(profile);
  }

  /**
   * 删除一个模型。是否被会话引用由调用方检查。
   * @param {string} id 模型 id。
   * @returns {boolean} 是否删除。
   */
  removeModel(id) {
    const index = this.value.models.findIndex((item) => item.id === id);
    if (index === -1) throw new SettingsError('模型不存在', 404);
    this.value.models.splice(index, 1);
    this.save();
    return true;
  }

  /**
   * 预设 prompt 的公开视图。预设内容本来就在浏览器里使用，不含密钥。
   * @returns {object[]} 预设列表。
   */
  listPromptViews() {
    return this.value.prompts.map(clonePrompt);
  }

  /**
   * 获取一个预设 prompt。
   * @param {string} id 预设 id。
   * @returns {object | undefined} 预设副本。
   */
  getPrompt(id) {
    const prompt = this.value.prompts.find((item) => item.id === id);
    return prompt === undefined ? undefined : clonePrompt(prompt);
  }

  /**
   * 添加一个预设 prompt。
   * @param {object} input {name, content}。
   * @returns {object} 新预设。
   */
  addPrompt(input) {
    const normalized = normalizePromptInput(input, undefined);
    let id;
    do {
      id = randomUUID();
    } while (this.value.prompts.some((item) => item.id === id));
    const prompt = { id, ...normalized };
    this.value.prompts.push(prompt);
    this.save();
    return clonePrompt(prompt);
  }

  /**
   * 修改一个预设 prompt。修改只影响之后创建的新会话。
   * @param {string} id 预设 id。
   * @param {object} patch {name?, content?}。
   * @returns {object} 修改后的预设。
   */
  updatePrompt(id, patch) {
    const index = this.value.prompts.findIndex((item) => item.id === id);
    if (index === -1) throw new SettingsError('预设 prompt 不存在', 404);
    const normalized = normalizePromptInput(patch, this.value.prompts[index]);
    const prompt = { id, ...normalized };
    this.value.prompts[index] = prompt;
    this.save();
    return clonePrompt(prompt);
  }

  /**
   * 删除一个预设 prompt。已创建会话保存的是当时完整的系统 prompt，不受影响。
   * @param {string} id 预设 id。
   * @returns {boolean} 是否删除。
   */
  removePrompt(id) {
    const index = this.value.prompts.findIndex((item) => item.id === id);
    if (index === -1) throw new SettingsError('预设 prompt 不存在', 404);
    this.value.prompts.splice(index, 1);
    this.save();
    return true;
  }

  /**
   * 供模型和状态接口使用的完整设置；永远不返回 API Key。
   * @returns {object} 公开设置。
   */
  publicView() {
    return {
      models: this.listModelViews(),
      prompts: this.listPromptViews(),
      defaultPrompt: {
        name: DEFAULT_PROMPT_NAME,
        content: SYSTEM_PROMPT,
      },
      eventDeliveryEnabled: this.eventDeliveryEnabled,
    };
  }

  /**
   * 是否至少有一个模型配置完整、可用于新会话。
   * @returns {boolean} 是否有可用模型。
   */
  hasReadyModel() {
    return this.value.models.some((profile) => publicModel(profile).ready);
  }
}
