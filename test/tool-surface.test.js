import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionLog } from '../src/sessions/log.js';
import { buildToolDefinitions } from '../src/tools/definitions.js';

const TOOL_NAMES = [
  'mc_status',
  'mc_help',
  'mc_player',
  'mc_inventory',
  'mc_world',
  'mc_chat',
  'mc_screenshot',
  'mc_cursor',
  'mc_control',
  'wait',
  'mc_craft',
  'mc_hotbar',
  'mc_furnace',
  'mc_chest',
  'mc_look',
  'mc_eat',
  'mc_mine',
  'mc_place',
  'mc_interact',
  'mc_baritone',
  'mc_killaura',
  'mc_request',
  'mc_run_lua',
  'mc_stop_lua',
  'subscribe_mc_event',
  'get_mc_event_types',
  'ask_user_question',
];

test('工具面包含 DSH MC 模式的 27 个工具且顺序一致', () => {
  const definitions = buildToolDefinitions();
  assert.deepEqual(definitions.map((definition) => definition.name), TOOL_NAMES);
  assert.equal(definitions.some((definition) => definition.name.startsWith('knowledge_')), false);
  assert.equal(definitions.some((definition) => definition.name === 'exit_plan_mode'), false);
  const byName = new Map(definitions.map((definition) => [definition.name, definition]));
  assert.deepEqual(byName.get('mc_interact').parameters.required, ['action']);
  assert.deepEqual(byName.get('mc_killaura').parameters.properties.action.enum, [
    'state',
    'on',
    'off',
    'toggle',
    'reload',
    'config',
  ]);
  assert.equal(byName.get('mc_status').parameters.additionalProperties, false);
  for (const definition of definitions) {
    assert.equal(definition.parameters.type, 'object', definition.name);
  }
});

test('新会话保存完整工具快照，旧会话的快照不被改写', () => {
  const root = mkdtempSync(join(tmpdir(), 'mineagent-mc-tool-surface-test-'));
  try {
    const oldTools = [{ name: 'wait', description: '等待', parameters: { type: 'object' } }];
    const oldLog = SessionLog.create(root, {
      systemPrompt: 'OLD',
      tools: oldTools,
      imagePolicy: false,
    });
    const oldBefore = readFileSync(oldLog.file, 'utf8');

    const newLog = SessionLog.create(root, {
      systemPrompt: 'NEW',
      tools: buildToolDefinitions(),
      imagePolicy: false,
    });
    const header = JSON.parse(readFileSync(newLog.file, 'utf8').split('\n')[0]);
    assert.deepEqual(header.tools.map((tool) => tool.name), TOOL_NAMES);

    assert.equal(readFileSync(oldLog.file, 'utf8'), oldBefore);
    const oldHeader = JSON.parse(readFileSync(oldLog.file, 'utf8').split('\n')[0]);
    assert.deepEqual(oldHeader.tools, oldTools);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
