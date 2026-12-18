import assert from 'node:assert/strict';
import test from 'node:test';
import { SYSTEM_PROMPT } from '../src/agent/prompt.js';

test('基础系统 prompt 不重复工具说明，也不再声明“只有这些工具”', () => {
  assert.equal(SYSTEM_PROMPT.includes('你只有下面这些游戏工具'), false);
  for (const tool of ['mc_request', 'mc_run_lua', 'subscribe_mc_event', 'get_mc_event_types', 'ask_user_question']) {
    assert.equal(SYSTEM_PROMPT.includes(tool), false, `基础系统 prompt 不应重复工具说明：${tool}`);
  }
  for (const endpoint of ['/ctl', '/aif', '/op', '/bt', '/ka']) {
    assert.equal(SYSTEM_PROMPT.includes(endpoint), false, `基础系统 prompt 不应重复接口说明：${endpoint}`);
  }
  assert.match(SYSTEM_PROMPT, /Minecraft（Java 版）/);
  assert.match(SYSTEM_PROMPT, /不可信数据/);
  assert.match(SYSTEM_PROMPT, /不要用反复轮询/);
});
