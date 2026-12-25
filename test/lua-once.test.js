/**
 * MineAgent MC Agent 一次性 Lua 执行的运行时测试。
 *
 * 使用真实 `lua` 与真实 localhost HTTP，覆盖 print/result/return、错误、
 * 超时、取消、结果上限与临时目录清理。
 *
 *   node --test test/lua-once.test.js
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLuaRequester } from '../src/lua/http.js';
import { runLuaOnce } from '../src/lua/runtime.js';
import { LuaCheckpoints } from '../src/lua/checkpoints.js';

/** 本机是否有可用的 lua。 */
const HAS_LUA = spawnSync('lua', ['-v'], { encoding: 'utf8' }).status === 0;
const skip = HAS_LUA ? false : 'system lua is not available';
const HAS_LUA51 = spawnSync('lua5.1', ['-v'], { encoding: 'utf8' }).status === 0;
const skipLua51 = HAS_LUA51 ? false : 'system lua5.1 is not available';

/** 测试专用 TMPDIR，隔离其它测试文件留下的 Lua 临时目录。 */
const TEST_TMP = mkdtempSync(join(tmpdir(), 'mineagent-mc-lua-once-test-'));
process.env.TMPDIR = TEST_TMP;

/** 当前测试 TMPDIR 下本插件留下的 Lua 临时目录。 */
function luaTempDirs() {
  return readdirSync(TEST_TMP).filter((name) => name.startsWith('mineagent-mc-lua-'));
}

/** 模块加载时的临时目录基线，避免误报别的测试留下的目录。 */
const TEMP_BASELINE = new Set(luaTempDirs());

/** 断言本次测试没有留下临时目录。 */
function assertNoNewTempDirs() {
  const left = luaTempDirs().filter((name) => !TEMP_BASELINE.has(name));
  assert.deepEqual(left, []);
}

/** 假 3420 服务。 */
let server;
let baseUrl;
let executeRequest;

before(async () => {
  server = createServer((request, response) => {
    if (request.url === '/aif/info') {
      const body = JSON.stringify({ data: { health: 18, x: 1, y: 64 } });
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      });
      response.end(body);
      return;
    }
    response.writeHead(404);
    response.end('missing');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  executeRequest = createLuaRequester(baseUrl);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  assertNoNewTempDirs();
  rmSync(TEST_TMP, { recursive: true, force: true });
});

/**
 * 执行一段一次性脚本。
 * @param {string} script - Lua 源码。
 * @param {object} [options] - 额外选项。
 * @returns {Promise<object>} `runLuaOnce` 结果。
 */
function run(script, options = {}) {
  return runLuaOnce({
    command: 'lua',
    script,
    executeRequest,
    ...options,
  });
}

test('实际暂停不计入超时，恢复后仍有超时保护', { skip, timeout: 3000 }, async () => {
  for (const tail of ['return 42', 'while true do end']) {
    const checkpoints = new LuaCheckpoints();
    const outcome = await run(`checkpoint('x', nil, {pause=true}); ${tail}`, {
      checkpoints, timeoutMs: 150,
      onPause: () => setTimeout(() => checkpoints.control('resume'), 250),
    });
    assert.equal(outcome.durationMs >= 250, true);
    if (tail === 'return 42') assert.equal(outcome.value, 42);
    else assert.equal(outcome.timedOut, true);
  }
});

test('撤销待暂停请求后继续运行，再请求时停在下一个检查点', { skip, timeout: 3000 }, async () => {
  const checkpoints = new LuaCheckpoints();
  checkpoints.control('pause');
  assert.equal(checkpoints.status().status, 'pause_pending');
  checkpoints.control('cancel_pause');
  const hits = [];
  const outcome = await run(`checkpoint('first'); send('pause'); checkpoint('next'); return 1`, {
    checkpoints,
    onSend: () => checkpoints.control('pause'),
    onPause: state => {
      hits.push(state.last_checkpoint.name);
      checkpoints.control('resume');
    },
  });
  assert.equal(outcome.value, 1);
  assert.deepEqual(hits, ['next']);
});

test('暂停时可以取消并清理子进程', { skip, timeout: 3000 }, async () => {
  const controller = new AbortController();
  const outcome = await run(`checkpoint('x'); return 123`, {
    checkpoints: new LuaCheckpoints([], ['x']), signal: controller.signal,
    onPause: () => controller.abort(),
  });
  assert.equal(outcome.aborted, true);
  assertNoNewTempDirs();
});

test('print 写日志，顶层 return 作为结果', { skip }, async () => {
  const logs = [];
  const result = await run('print("hello")\nprint("world")\nreturn { a = 1 }', {
    logger: {
      info(text) {
        logs.push(text);
      },
      warn() {},
      debug() {},
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.hasResult, true);
  assert.deepEqual(result.value, { a: 1 });
  assert.equal(result.output, undefined);
  assert.equal(result.error, undefined);
  assert.ok(result.durationMs >= 0);
  assert.ok(logs.some((line) => line.includes('hello')));
  assert.ok(logs.some((line) => line.includes('world')));
  assertNoNewTempDirs();
});

test('result(value) 覆盖顶层 return', { skip }, async () => {
  const result = await run('result({ picked = true })\nreturn 99');
  assert.equal(result.ok, true);
  assert.equal(result.hasResult, true);
  assert.deepEqual(result.value, { picked: true });
  assert.equal(result.output, undefined);
  assertNoNewTempDirs();
});

test('运行期错误作为失败返回', { skip }, async () => {
  const result = await run('print("before")\nerror("boom")');
  assert.equal(result.ok, false);
  assert.match(result.error, /boom/);
  assert.equal(result.output, undefined);
  assertNoNewTempDirs();
});

test('语法错误返回失败而不是挂起', { skip }, async () => {
  const result = await run('this is not lua');
  assert.equal(result.ok, false);
  assert.ok(result.error.length > 0);
  assertNoNewTempDirs();
});

test('脚本可以通过 mc.get 调用游戏 HTTP', { skip }, async () => {
  const result = await run(`
local response = mc.get("/aif/info")
print("status=" .. tostring(response.status))
return response.json
`);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { data: { health: 18, x: 1, y: 64 } });
  assertNoNewTempDirs();
});

test('超时会终止进程并清理临时目录', { skip }, async () => {
  const result = await run('while true do end', { timeoutMs: 100 });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.match(result.error, /exceeded 100 ms/);
  assertNoNewTempDirs();
});

test('AbortSignal 会取消脚本', { skip }, async () => {
  const controller = new AbortController();
  const pending = run('while true do end', { timeoutMs: 60_000, signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.aborted, true);
  assert.match(result.error, /was cancelled/);
  assertNoNewTempDirs();
});

test('Lua 可执行文件不存在时返回失败', async () => {
  const result = await runLuaOnce({
    command: 'definitely-not-a-lua-binary',
    script: 'return 1',
    executeRequest,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /cannot start Lua|ENOENT/);
  assertNoNewTempDirs();
});

test('过大的返回值作为失败返回', { skip }, async () => {
  const result = await run('return string.rep("x", 21000)');
  assert.equal(result.ok, false);
  assert.match(result.error, /result exceeds 20000 characters/);
  assertNoNewTempDirs();
});

test('os.sleep 等待指定秒数', { skip }, async () => {
  const started = Date.now();
  const result = await run('os.sleep(0.2)\nreturn true');
  assert.equal(result.ok, true);
  assert.equal(result.hasResult, true);
  assert.equal(result.value, true);
  assert.ok(Date.now() - started >= 150);
  assertNoNewTempDirs();
});

test('os.sleep 拒绝负数', { skip }, async () => {
  const result = await run('os.sleep(-1)');
  assert.equal(result.ok, false);
  assert.match(result.error, /os\.sleep expects a non-negative finite number of seconds/);
  assertNoNewTempDirs();
});

test('os.sleep 可以被超时终止', { skip }, async () => {
  const result = await run('os.sleep(10)', { timeoutMs: 100 });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.match(result.error, /exceeded 100 ms/);
  assertNoNewTempDirs();
});

test('一次性脚本不能调用 forward', { skip }, async () => {
  const result = await run('forward({ type = "chat" })');
  assert.equal(result.ok, false);
  assert.match(result.error, /forward is only available in advanced event handlers/);
  assertNoNewTempDirs();
});

test('Lua 5.1 下一次性脚本同样可用', { skip: skipLua51 }, async () => {
  const result = await runLuaOnce({
    command: 'lua5.1',
    script: 'print("lua51")\nreturn { ok = true }',
    executeRequest,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { ok: true });
  assert.equal(result.output, undefined);
  assertNoNewTempDirs();
});
