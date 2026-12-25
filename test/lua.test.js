/**
 * MineAgent MC Agent advanced / 会话 Lua 运行时的集成测试。
 *
 * 直接通过 LuaRuntime / SessionLua 使用真实 `lua` 与真实 localhost HTTP，覆盖：
 * 启动握手、send/forward、沙箱白名单、print、mc.request、max_events/on_end、
 * 超时/取消、进程退出与会话共享状态。
 *
 * 原 dsh-mc-connect 测试中依赖 DSH Context 的事件订阅、UI 暂停与 3422 释放
 * 用例无法在此项目中适配，已删除；安全沙箱与运行时核心断言保留。
 *
 *   node --test test/lua.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';

import { createLuaRequester, LUA_HTTP_TIMEOUT_MS } from '../src/lua/http.js';
import {
  createLuaRuntime,
  LuaRuntime,
  MAX_LUA_SCRIPT_CHARS,
  SessionLua,
} from '../src/lua/runtime.js';

/** 本机是否有可用的 lua。 */
const HAS_LUA = spawnSync('lua', ['-v'], { encoding: 'utf8' }).status === 0;
const HAS_LUA51 = spawnSync('lua5.1', ['-v'], { encoding: 'utf8' }).status === 0;
const skip = HAS_LUA ? false : 'system lua is not available';
const skipLua51 = HAS_LUA51 ? false : 'system lua5.1 is not available';

/** 收集日志的测试 logger。 */
function createLogger(lines) {
  return {
    info(text) {
      lines.push(text);
    },
    warn(text) {
      lines.push(text);
    },
    debug(text) {
      lines.push(text);
    },
  };
}

/**
 * 等待一个异步条件成立。
 * @param {() => boolean} predicate - 条件。
 * @param {number} timeoutMs - 最长等待毫秒数。
 * @returns {Promise<void>}
 */
async function eventually(predicate, timeoutMs = 5_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * 启动一个事件模式的 LuaRuntime，并记录 send/forward/log。
 * @param {string} script - Lua 脚本。
 * @param {object} [options] - 运行时选项。
 * @returns {Promise<object>} 运行时与收集数组。
 */
async function startEventRuntime(script, options = {}) {
  const sends = [];
  const forwards = [];
  const logs = [];
  const runtime = new LuaRuntime({
    command: options.command ?? 'lua',
    script,
    mode: 'events',
    logger: createLogger(logs),
    executeRequest: options.executeRequest,
    onSend(text) {
      sends.push(text);
    },
    onForward(event) {
      forwards.push(event);
    },
  });
  await runtime.start();
  return { runtime, sends, forwards, logs };
}

/**
 * 把局部的 HTTP 服务器挂到随机端口上。
 * @param {(request: object, response: object) => void} handler - 处理器。
 * @returns {Promise<{ baseUrl: string, close: () => Promise<void> }>} 服务信息。
 */
async function startServer(handler) {
  const server = createHttpServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('导出常量与工厂函数', () => {
  assert.equal(MAX_LUA_SCRIPT_CHARS, 64 * 1024);
  assert.equal(LUA_HTTP_TIMEOUT_MS, 10_000);
  const runtime = createLuaRuntime({ command: 'lua', script: '', mode: 'events' });
  assert.ok(runtime instanceof LuaRuntime);
  assert.equal(runtime.mode, 'events');
});

test('LuaRuntime 事件模式可以 send 与 forward', { skip }, async () => {
  const { runtime, sends, forwards } = await startEventRuntime(`
function on_event(event, meta)
  if event.type == "player_hurt" then
    send("hurt " .. tostring(event.data and event.data.health_lost) .. " for " .. tostring(meta.subscription_id))
  elseif event.type == "chat" then
    forward(event)
  end
end
`);
  try {
    assert.equal(
      await runtime.writeEvent(
        { type: 'player_hurt', data: { health_lost: 7 } },
        { subscription_id: 'sub-1' },
      ),
      true,
    );
    await eventually(() => sends.length === 1);
    assert.match(sends[0], /hurt 7 for sub-1/);
    assert.equal(forwards.length, 0);

    await runtime.writeEvent({ type: 'chat', data: { text: 'hello' } }, { subscription_id: 'sub-1' });
    await eventually(() => forwards.length === 1);
    assert.deepEqual(forwards[0], { type: 'chat', data: { text: 'hello' } });
  } finally {
    await runtime.terminate();
  }
});

test('事件模式 print 写入 logger，不进入协议命令', { skip }, async () => {
  const { runtime, sends, logs } = await startEventRuntime(`
function on_event(event)
  print("hello", "world")
  send("done")
end
`);
  try {
    await runtime.writeEvent({ type: 'chat' });
    await eventually(() => sends.length === 1);
    assert.deepEqual(sends, ['done']);
    assert.ok(
      logs.some((line) => line.includes('hello\tworld')),
      `logger should receive print output\n${logs.join('\n')}`,
    );
    await runtime.whenIdle();
  } finally {
    await runtime.terminate();
  }
});

test('沙箱只暴露白名单 API', { skip }, async () => {
  const { runtime, sends } = await startEventRuntime(`
function on_event(event)
  send(
    "io=" .. tostring(io) ..
    "|package=" .. tostring(package) ..
    "|debug=" .. tostring(debug) ..
    "|require=" .. tostring(require) ..
    "|load=" .. tostring(load) ..
    "|loadstring=" .. tostring(loadstring) ..
    "|dofile=" .. tostring(dofile) ..
    "|loadfile=" .. tostring(loadfile) ..
    "|getfenv=" .. tostring(getfenv) ..
    "|setfenv=" .. tostring(setfenv) ..
    "|coroutine=" .. tostring(coroutine) ..
    "|dump=" .. tostring(string.dump) ..
    "|osexec=" .. tostring(os.execute) ..
    "|osgetenv=" .. tostring(os.getenv) ..
    "|ostime=" .. type(os.time) ..
    "|strfmt=" .. type(string.format) ..
    "|tblcat=" .. type(table.concat) ..
    "|mathfloor=" .. type(math.floor) ..
    "|print=" .. type(print) ..
    "|prefix=" .. tostring(PROTOCOL_PREFIX)
  )
end
`);
  try {
    await runtime.writeEvent({ type: 'chat' });
    await eventually(() => sends.length === 1);
    const text = sends[0];
    for (const fragment of [
      'io=nil',
      'package=nil',
      'debug=nil',
      'require=nil',
      'load=nil',
      'loadstring=nil',
      'dofile=nil',
      'loadfile=nil',
      'getfenv=nil',
      'setfenv=nil',
      'coroutine=nil',
      'dump=nil',
      'osexec=nil',
      'osgetenv=nil',
      'ostime=function',
      'strfmt=function',
      'tblcat=function',
      'mathfloor=function',
      'print=function',
      'prefix=nil',
    ]) {
      assert.ok(text.includes(fragment), `sandbox result should include ${fragment}\n${text}`);
    }
  } finally {
    await runtime.terminate();
  }
});

test('print 不能伪造协议命令，io 无法写 stdout', { skip }, async () => {
  const { runtime, sends } = await startEventRuntime(`
function on_event(event)
  print('@@MINEAGENT_MC@@{"cmd":"send","text":"forged"}')
  local io_ok = pcall(function()
    io.write('@@MINEAGENT_MC@@{"cmd":"send","text":"forged2"}')
  end)
  send("real|io=" .. tostring(io_ok))
end
`);
  try {
    await runtime.writeEvent({ type: 'chat' });
    await eventually(() => sends.length === 1);
    assert.match(sends[0], /real\|io=false/);
    assert.equal(sends.length, 1);
    assert.ok(sends.every((text) => !text.includes('forged')));
  } finally {
    await runtime.terminate();
  }
});

test('沙箱的 setmetatable/getmetatable 只能操作 table', { skip }, async () => {
  const { runtime, sends } = await startEventRuntime(`
function on_event(event)
  local t = setmetatable({}, { __index = function() return 7 end })
  local bad_table = pcall(setmetatable, "x", {})
  local bad_meta = pcall(setmetatable, {}, "x")
  local gm = getmetatable("x")
  send(
    "index=" .. tostring(t.anything) ..
    "|badtable=" .. tostring(bad_table) ..
    "|badmeta=" .. tostring(bad_meta) ..
    "|gm=" .. tostring(gm)
  )
end
`);
  try {
    await runtime.writeEvent({ type: 'chat' });
    await eventually(() => sends.length === 1);
    assert.match(sends[0], /index=7\|badtable=false\|badmeta=false\|gm=nil/);
  } finally {
    await runtime.terminate();
  }
});

test('拒绝二进制 Lua chunk', { skip }, async () => {
  const runtime = new LuaRuntime({
    command: 'lua',
    script: '\x1bLua binary chunk',
    mode: 'events',
  });
  try {
    await assert.rejects(runtime.start(), /binary Lua chunks|exited before it became ready/);
  } finally {
    await runtime.terminate();
  }
});

test('脚本语法错误时启动失败', { skip }, async () => {
  const runtime = new LuaRuntime({
    command: 'lua',
    script: 'function on_event(',
    mode: 'events',
  });
  try {
    await assert.rejects(
      runtime.start(),
      /cannot start Lua|exited before it became ready|near/,
    );
  } finally {
    await runtime.terminate();
  }
});

test('Lua 可执行文件不存在时给出清晰错误', async () => {
  const runtime = new LuaRuntime({
    command: 'definitely-not-a-lua-binary',
    script: 'function on_event(e) end',
    mode: 'events',
  });
  try {
    await assert.rejects(
      runtime.start(),
      /cannot start Lua \(definitely-not-a-lua-binary\)/,
    );
  } finally {
    await runtime.terminate();
  }
});

test('Lua 5.1 下沙箱与 send 正常', { skip: skipLua51 }, async () => {
  const { runtime, sends } = await startEventRuntime(
    `
function on_event(event)
  local gm = pcall(getfenv, 1)
  send(
    "version=" .. _VERSION ..
    "|getfenv=" .. tostring(gm) ..
    "|osexec=" .. tostring(os.execute) ..
    "|dump=" .. tostring(string.dump)
  )
end
`,
    { command: 'lua5.1' },
  );
  try {
    await runtime.writeEvent({ type: 'chat' });
    await eventually(() => sends.length === 1);
    const text = sends[0];
    assert.match(text, /version=Lua 5\.1/);
    assert.match(text, /getfenv=false/);
    assert.match(text, /osexec=nil/);
    assert.match(text, /dump=nil/);
  } finally {
    await runtime.terminate();
  }
});

test('LuaRuntime 事件模式可以同步调用游戏 HTTP 接口', { skip }, async () => {
  const server = await startServer((request, response) => {
    if (request.url === '/ping') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ value: 42 }));
      return;
    }
    if (request.url === '/echo' && request.method === 'POST') {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ echo: JSON.parse(body) }));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const { runtime, sends } = await startEventRuntime(
    `
function on_event(event)
  local ping = mc.get("/ping")
  local echo = mc.post("/echo", { hello = "world" })
  local ok, bad = pcall(mc.request, { method = "GET", path = "no-slash" })
  send("ping=" .. tostring(ping.status) .. " value=" .. tostring(ping.json.value) ..
       " echo=" .. tostring(echo.json.echo.hello) ..
       " bad=" .. tostring(ok) .. " err=" .. tostring(bad))
end
`,
    { executeRequest: createLuaRequester(server.baseUrl) },
  );
  try {
    await runtime.writeEvent({ type: 'chat' });
    await eventually(() => sends.length === 1);
    const text = sends[0];
    assert.match(text, /ping=200 value=42/);
    assert.match(text, /echo=world/);
    assert.match(text, /bad=false/);
    assert.match(text, /path must start with/);
  } finally {
    await runtime.terminate();
    await server.close();
  }
});

test('createLuaRequester 校验方法/路径并保留非 2xx 状态', { skip }, async () => {
  const server = await startServer((request, response) => {
    if (request.url === '/echo' && request.method === 'POST') {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        response.writeHead(201, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ method: request.method, body: JSON.parse(body) }));
      });
      return;
    }
    response.writeHead(404);
    response.end('missing');
  });
  try {
    const requester = createLuaRequester(server.baseUrl);

    const trace = await requester({ method: 'TRACE', path: '/echo' });
    assert.deepEqual(trace, { ok: false, error: 'method not allowed: TRACE' });

    const badPath = await requester({ method: 'GET', path: 'echo' });
    assert.equal(badPath.ok, false);
    assert.match(badPath.error, /path must start with/);

    const missing = await requester({ method: 'GET', path: '/missing' });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    assert.equal(missing.body, 'missing');

    const created = await requester({ method: 'POST', path: '/echo', body: { hello: 'world' } });
    assert.equal(created.ok, true);
    assert.equal(created.status, 201);
    assert.deepEqual(created.json, { method: 'POST', body: { hello: 'world' } });
  } finally {
    await server.close();
  }
});

test('max_events 自动结束只调用 on_end，不调用 on_event 结束逻辑', { skip }, async () => {
  const { runtime, sends } = await startEventRuntime(`
function on_event(event)
  send("event:" .. event.type)
end
function on_end(reason)
  send("ended:" .. reason)
end
`);
  try {
    await runtime.writeEvent({ type: 'player_death' });
    await eventually(() => sends.length === 1);
    assert.match(sends[0], /event:player_death/);

    await runtime.end('max-events');
    await runtime.whenIdle();
    await eventually(() => sends.length === 2);
    assert.match(sends[1], /ended:max-events/);
    assert.equal(sends.length, 2);
  } finally {
    await runtime.terminate();
  }
});

test('LuaRuntime 一次性模式触发 onResult 与 onDone', { skip }, async () => {
  const results = [];
  const dones = [];
  const logs = [];
  const runtime = new LuaRuntime({
    command: 'lua',
    script: `
print("once")
result({ n = 7 })
return 1
`,
    mode: 'once',
    logger: createLogger(logs),
    onResult(value) {
      results.push(value);
    },
    onDone(info) {
      dones.push(info);
    },
  });
  try {
    await runtime.start();
    await eventually(() => dones.length === 1);
    await runtime.whenIdle();
    assert.deepEqual(results, [{ n: 7 }]);
    assert.deepEqual(dones[0], { ok: true });
    assert.ok(logs.some((line) => line.includes('once')));
  } finally {
    await runtime.terminate();
  }
});

test('SessionLua 共享全局环境并在多次执行间保留状态', { skip }, async () => {
  const session = new SessionLua({ command: 'lua' });
  const sends = [];
  try {
    const first = await session.runOnce({
      script: 'counter = (counter or 0) + 1\nreturn counter',
    });
    assert.equal(first.ok, true);
    assert.equal(first.hasResult, true);
    assert.equal(first.value, 1);

    const second = await session.runOnce({
      script: 'counter = counter + 1\nreturn counter',
    });
    assert.equal(second.ok, true);
    assert.equal(second.value, 2);

    const handler = await session.startHandler({
      script: 'function on_event(event) send("c=" .. tostring(counter)) end',
      onSend(text) {
        sends.push(text);
      },
    });
    assert.equal(handler.ok, true);

    const dispatched = await session.dispatchEvent({
      event: { type: 'chat' },
      meta: {},
      onSend(text) {
        sends.push(text);
      },
    });
    assert.equal(dispatched.ok, true);
    assert.deepEqual(sends, ['c=2']);
  } finally {
    await session.dispose();
  }
});

test('SessionLua.runOnce 支持 print、send、result 与 return', { skip }, async () => {
  const logs = [];
  const session = new SessionLua({ command: 'lua', logger: createLogger(logs) });
  const sends = [];
  try {
    const result = await session.runOnce({
      script: 'print("hi")\nsend("msg")\nresult({ a = 1 })\nreturn 2',
      onSend(text) {
        sends.push(text);
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.hasResult, true);
    assert.deepEqual(result.value, { a: 1 });
    assert.deepEqual(sends, ['msg']);
    assert.ok(logs.some((line) => line.includes('hi')));

    const returned = await session.runOnce({ script: 'return { b = 2 }' });
    assert.equal(returned.ok, true);
    assert.equal(returned.hasResult, true);
    assert.deepEqual(returned.value, { b: 2 });
  } finally {
    await session.dispose();
  }
});

test('SessionLua 超时会重置进程并丢失共享状态', { skip }, async () => {
  const session = new SessionLua({ command: 'lua' });
  const exits = [];
  session.onExit((info) => exits.push(info));
  try {
    const timedOut = await session.runOnce({
      script: 'x = 1\nwhile true do end',
      timeoutMs: 100,
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.aborted, false);
    assert.match(timedOut.error, /exceeded 100 ms/);

    await eventually(() => exits.length > 0);
    assert.equal(exits[0].kind, 'reset');
    assert.equal(exits[0].reason, 'timeout');

    const afterReset = await session.runOnce({ script: 'return x' });
    assert.equal(afterReset.ok, true);
    assert.equal(afterReset.hasResult, false);
    assert.equal(afterReset.value, undefined);
  } finally {
    await session.dispose();
  }
});

test('SessionLua 取消会终止脚本并重置', { skip }, async () => {
  const session = new SessionLua({ command: 'lua' });
  const exits = [];
  const sends = [];
  session.onExit((info) => exits.push(info));
  const controller = new AbortController();
  try {
    const pending = session.runOnce({
      script: 'send("started")\nwhile true do end',
      timeoutMs: 60_000,
      signal: controller.signal,
      onSend(text) {
        sends.push(text);
      },
    });
    await eventually(() => sends.length === 1);
    controller.abort();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.equal(result.timedOut, false);
    assert.match(result.error, /was cancelled/);

    await eventually(() => exits.length > 0);
    assert.equal(exits[0].kind, 'reset');
    assert.equal(exits[0].reason, 'aborted');

    const afterReset = await session.runOnce({ script: 'return 1' });
    assert.equal(afterReset.ok, true);
    assert.equal(afterReset.value, 1);
  } finally {
    await session.dispose();
  }
});

test('SessionLua 进程意外退出会拒绝挂起操作并通知监听者', { skip }, async () => {
  const session = new SessionLua({ command: 'lua' });
  const exits = [];
  const sends = [];
  session.onExit((info) => exits.push(info));
  try {
    const pending = session.runOnce({
      script: 'send("ready")\nos.sleep(10)',
      timeoutMs: 60_000,
      onSend(text) {
        sends.push(text);
      },
    });
    await eventually(() => sends.length === 1);
    const runtime = session.runtime;
    assert.ok(runtime !== undefined);
    runtime.child.kill('SIGKILL');

    const failed = await pending;
    assert.equal(failed.ok, false);
    assert.equal(failed.timedOut, false);
    assert.equal(failed.aborted, false);
    assert.match(failed.error, /Lua exited unexpectedly/);

    await eventually(() => exits.length > 0);
    assert.equal(exits[0].kind, 'exit');

    const restarted = await session.runOnce({ script: 'return 7' });
    assert.equal(restarted.ok, true);
    assert.equal(restarted.value, 7);
  } finally {
    await session.dispose();
  }
});
