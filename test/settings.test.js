import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Settings, SettingsError, normalizeBaseUrl } from '../src/settings.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'mineagent-mc-settings-test-'));
}

test('首次启动有一个未配置 Key 的默认模型；设置对外不含 API Key', () => {
  const root = tempDir();
  try {
    const settings = new Settings(join(root, 'settings.json'));
    const view = settings.publicView();
    assert.equal(view.models.length, 1);
    assert.equal(view.models[0].id, 'default');
    assert.equal(view.models[0].name, 'DeepSeek Flash');
    assert.equal(view.models[0].model, 'deepseek-flash');
    assert.equal(view.models[0].hasApiKey, false);
    assert.equal(view.models[0].ready, false);
    assert.equal(settings.hasReadyModel(), false);
    assert.equal('apiKey' in view.models[0], false);
    assert.deepEqual(view.prompts, []);
    assert.equal(view.defaultPrompt.name, '默认 prompt');
    assert.match(view.defaultPrompt.content, /You are controlling the local Minecraft/);
    assert.equal(view.models[0].reasoningEffort, '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('预设 prompt 可以添加、修改和删除，内容与名称持久化', () => {
  const root = tempDir();
  try {
    const file = join(root, 'settings.json');
    const settings = new Settings(file);
    const created = settings.addPrompt({
      name: '生存开局',
      content: '你是生存模式助手。先确认玩家位置，再收集木材。',
    });
    assert.equal(typeof created.id, 'string');
    assert.equal(created.name, '生存开局');
    assert.equal(created.content, '你是生存模式助手。先确认玩家位置，再收集木材。');
    assert.deepEqual(settings.publicView().prompts, [created]);
    const renamed = settings.updatePrompt(created.id, { name: '生存模式开局' });
    assert.equal(renamed.name, '生存模式开局');
    assert.equal(renamed.content, created.content);
    const updated = settings.updatePrompt(created.id, { content: '新的系统 prompt。' });
    assert.equal(updated.name, '生存模式开局');
    assert.equal(updated.content, '新的系统 prompt。');
    const second = settings.addPrompt({ name: '建筑', content: '你是建筑助手。' });
    assert.notEqual(second.id, created.id);
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(raw.prompts.length, 2);
    assert.equal(raw.prompts[0].content, '新的系统 prompt。');
    const reread = new Settings(file);
    assert.equal(reread.listPromptViews().length, 2);
    assert.equal(reread.getPrompt(created.id).name, '生存模式开局');
    settings.removePrompt(created.id);
    assert.equal(settings.listPromptViews().length, 1);
    assert.throws(
      () => settings.updatePrompt('missing', { name: 'x' }),
      (error) => error instanceof SettingsError && error.status === 404,
    );
    assert.throws(
      () => settings.addPrompt({ name: '空内容', content: '   ' }),
      (error) => error instanceof SettingsError && /不能为空/.test(error.message),
    );
    assert.throws(
      () => settings.addPrompt({ name: '', content: 'x' }),
      (error) => error instanceof SettingsError,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('可添加多个模型，每个模型独立保存地址、模型名、Key 和图片能力', () => {
  const root = tempDir();
  try {
    const settings = new Settings(join(root, 'settings.json'));
    const a = settings.addModel({
      name: 'GPT 主模型',
      baseUrl: 'https://api.openai.com/v1/',
      model: 'gpt-test',
      apiKey: 'key-a',
      supportsImages: true,
      reasoningEffort: '',
    });
    const b = settings.addModel({
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      apiKey: 'key-b',
      supportsImages: false,
    });
    assert.notEqual(a.id, b.id);
    assert.equal(a.hasApiKey, true);
    assert.deepEqual(settings.getModel(a.id), {
      id: a.id,
      name: 'GPT 主模型',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-test',
      apiKey: 'key-a',
      supportsImages: true,
      reasoningEffort: '',
    });
    assert.equal(settings.listModelViews().length, 3);
    assert.equal(settings.listModelViews().some((model) => 'apiKey' in model), false);
    assert.equal(settings.hasReadyModel(), true);
    assert.equal(settings.resolveSessionModel({ modelId: b.id }).profile.name, 'DeepSeek');
    const raw = readFileSync(join(root, 'settings.json'), 'utf8');
    assert.match(raw, /key-b/);
    // 返回给调用方的副本被修改，不应该改到内部设置。
    const copy = settings.getModel(a.id);
    copy.apiKey = 'mutated';
    assert.equal(settings.getModel(a.id).apiKey, 'key-a');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('模型可选保存 reasoningEffort，留空表示不发送并保留提供方默认', () => {
  const root = tempDir();
  try {
    const file = join(root, 'settings.json');
    const settings = new Settings(file);
    const model = settings.addModel({
      name: '推理模型',
      baseUrl: 'https://api.example.com/v1',
      model: 'reasoner',
      apiKey: 'key',
      reasoningEffort: ' HIGH ',
    });
    assert.equal(model.reasoningEffort, 'high');
    assert.equal(settings.getModel(model.id).reasoningEffort, 'high');
    const changed = settings.updateModel(model.id, { reasoningEffort: 'max' });
    assert.equal(changed.reasoningEffort, 'max');
    const unchanged = settings.updateModel(model.id, { name: '推理模型 2' });
    assert.equal(unchanged.reasoningEffort, 'max');
    const cleared = settings.updateModel(model.id, { reasoningEffort: '' });
    assert.equal(cleared.reasoningEffort, '');
    const reread = new Settings(file);
    assert.equal(reread.getModel(model.id).reasoningEffort, '');
    assert.throws(
      () => settings.updateModel(model.id, { reasoningEffort: 'not allowed value' }),
      (error) => error instanceof SettingsError && /reasoningEffort/.test(error.message),
    );
    assert.throws(
      () => settings.updateModel(model.id, { reasoningEffort: 3 }),
      (error) => error instanceof SettingsError && /reasoningEffort/.test(error.message),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('编辑模型时省略 apiKey 保留、空字符串清除；可更新图片能力', () => {
  const root = tempDir();
  try {
    const settings = new Settings(join(root, 'settings.json'));
    const model = settings.addModel({
      name: 'A',
      baseUrl: 'https://api.example.com/v1',
      model: 'a',
      apiKey: 'keep-me',
    });
    const renamed = settings.updateModel(model.id, { name: 'A2', supportsImages: true });
    assert.equal(renamed.name, 'A2');
    assert.equal(renamed.hasApiKey, true);
    assert.equal(settings.getModel(model.id).apiKey, 'keep-me');
    assert.equal(settings.getModel(model.id).supportsImages, true);
    const cleared = settings.updateModel(model.id, { apiKey: '' });
    assert.equal(cleared.hasApiKey, false);
    assert.equal(cleared.ready, false);
    const withKey = settings.updateModel(model.id, { apiKey: 'new-key' });
    assert.equal(withKey.ready, true);
    assert.equal(settings.getModel(model.id).apiKey, 'new-key');
    assert.throws(
      () => settings.updateModel('missing', { name: 'x' }),
      (error) => error instanceof SettingsError && error.status === 404,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('旧版单模型设置迁移成 default 模型；旧会话可按 default 回退', () => {
  const root = tempDir();
  try {
    const file = join(root, 'settings.json');
    writeFileSync(file, JSON.stringify({
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      apiKey: 'legacy-key',
      supportsImages: true,
      eventDeliveryEnabled: false,
    }));
    const settings = new Settings(file);
    assert.equal(settings.publicView().models.length, 1);
    assert.equal(settings.getModel('default').apiKey, 'legacy-key');
    assert.equal(settings.getModel('default').supportsImages, true);
    assert.equal(settings.eventDeliveryEnabled, false);
    assert.deepEqual(settings.resolveSessionModel({}).id, 'default');
    // 已保存的新格式空模型列表要尊重，不再凭空生成 default。
    settings.removeModel('default');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(saved.models, []);
    const empty = new Settings(file);
    assert.equal(empty.publicView().models.length, 0);
    assert.equal(empty.resolveSessionModel({}).id, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('非法地址和字段被拒绝；事件开关可独立保存', () => {
  const root = tempDir();
  try {
    const settings = new Settings(join(root, 'settings.json'));
    assert.throws(() => normalizeBaseUrl('not a url'), SettingsError);
    assert.throws(
      () => settings.addModel({ name: 'A', baseUrl: 'ftp://x', model: 'm' }),
      (error) => error instanceof SettingsError && /http/.test(error.message),
    );
    assert.throws(
      () => settings.addModel({ name: '', baseUrl: 'https://x', model: 'm' }),
      (error) => error instanceof SettingsError,
    );
    const view = settings.setEventDeliveryEnabled(false);
    assert.equal(view.eventDeliveryEnabled, false);
    const reread = new Settings(join(root, 'settings.json'));
    assert.equal(reread.eventDeliveryEnabled, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
