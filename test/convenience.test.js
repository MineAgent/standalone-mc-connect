import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { AgentSession } from '../src/agent/session.js';
import { McClients } from '../src/mc/http.js';
import { ToolRuntime } from '../src/tools/runtime.js';

const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.from([0, 0, 0, 2, 0, 0, 0, 3]),
]);

function send(response, status, body, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, { 'content-type': type });
  response.end(body);
}

function opResponse(command) {
  if (command.startsWith('craft ')) return '合成了 1 个';
  if (command.startsWith('inventory ')) return '已换到快捷栏';
  if (command.startsWith('furnace ')) return '熔炉操作完成';
  if (command.startsWith('chest ')) return '箱子操作完成';
  if (command.startsWith('look ')) return '已转向';
  if (command.startsWith('eat ')) return '吃完了';
  if (command === 'mine') return '挖完了';
  if (command === 'place') return '放置完成';
  if (command.startsWith('interact ')) return '交互完成';
  return '未知命令';
}

async function fakeMc({ headUnavailable = [], emptyPaths = [], failures = {} } = {}) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: request.method,
        url: request.url,
        body,
        headers: request.headers,
      });
      const failure = failures[request.url];
      if (failure !== undefined) {
        send(response, failure.status, failure.body ?? '', failure.type);
        return;
      }
      if (request.method === 'HEAD') {
        const key = request.url.replaceAll('/', '');
        if (headUnavailable.includes(key)) {
          send(response, 404, '');
          return;
        }
        response.writeHead(200);
        response.end();
        return;
      }
      if (emptyPaths.includes(request.url)) {
        send(response, 200, '');
        return;
      }
      if (request.method === 'GET' && request.url === '/') {
        send(response, 200, '接口索引：/ctl /aif /op /bt /ka');
        return;
      }
      if (request.method === 'GET' && request.url === '/ctl/') {
        send(response, 200, 'ctl 帮助');
        return;
      }
      if (request.method === 'GET' && request.url === '/aif/info') {
        send(response, 200, '坐标 0 64 0');
        return;
      }
      if (request.method === 'GET' && request.url === '/aif/inventory') {
        send(response, 200, '石头 ×64');
        return;
      }
      if (request.method === 'GET' && request.url === '/aif/world') {
        send(response, 200, '主世界 白天');
        return;
      }
      if (request.method === 'GET' && request.url === '/aif/msg') {
        send(response, 200, '聊天一行');
        return;
      }
      if (request.method === 'GET' && request.url === '/ctl/mouse') {
        send(response, 200, '光标 10 20');
        return;
      }
      if (request.method === 'GET' && request.url === '/ctl/prtsc') {
        response.writeHead(200, { 'content-type': 'image/png' });
        response.end(PNG);
        return;
      }
      if (request.method === 'POST' && request.url === '/ctl/') {
        send(response, 200, JSON.stringify({
          actions: [body.trim()],
          queued: 1,
          inWorld: true,
        }), 'application/json');
        return;
      }
      if (request.method === 'POST' && request.url === '/op/') {
        send(response, 200, opResponse(body));
        return;
      }
      if (request.method === 'POST' && request.url === '/bt/') {
        send(response, 200, 'Baritone 已接受');
        return;
      }
      if (request.method === 'GET' && request.url === '/ka/state') {
        send(response, 200, JSON.stringify({ enabled: false, targets: [] }), 'application/json');
        return;
      }
      if (request.method === 'POST' && request.url === '/ka/config') {
        send(response, 200, JSON.stringify({ updated: true, config: JSON.parse(body) }), 'application/json');
        return;
      }
      if (request.method === 'POST' && /^\/ka\/(on|off|toggle|reload)$/.test(request.url)) {
        send(response, 200, JSON.stringify({ enabled: true, targets: [] }), 'application/json');
        return;
      }
      send(response, 404, 'not found');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function runtime(url) {
  const eventHub = {
    async start() { return { status: 'subscribed' }; },
    async stopSession() { return false; },
    status() { return { status: 'inactive' }; },
  };
  return new ToolRuntime({
    clients: new McClients(url),
    baseUrl: url,
    luaCommand: 'lua',
    eventHub,
    settings: { value: {} },
  });
}

function sessionStub() {
  const jobs = new Map();
  const saveCalls = [];
  const session = {
    id: 's',
    jobs,
    log: {
      saveImage(data, mimeType) {
        saveCalls.push({ data, mimeType });
        return {
          type: 'image',
          assetId: `asset-${saveCalls.length}`,
          mimeType,
          bytes: data.length,
        };
      },
    },
    startJob(name, runner) {
      const id = `job-${jobs.size + 1}`;
      const controller = new AbortController();
      const job = { id, name, controller, promise: undefined };
      jobs.set(id, job);
      job.promise = runner(controller.signal, id);
      return job;
    },
    async stopLuaJob(id) {
      const job = jobs.get(id);
      if (job === undefined) return { stopped: false, reason: 'missing' };
      if (job.name !== 'mc_run_lua') return { stopped: false, reason: 'other', name: job.name };
      job.controller.abort();
      await job.promise.catch(() => {});
      return { stopped: true, name: job.name };
    },
    appendLog() {},
    injectContext() {},
    async askUser() { return []; },
  };
  return { session, jobs, saveCalls };
}

function call(tool, name, args, session, signal = new AbortController().signal) {
  return tool.execute(name, args, { session, callId: 'call-1', signal });
}

test('只读便利工具返回服务文本，mc_help 按前缀读取说明', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session } = sessionStub();
    const cases = [
      ['mc_player', '坐标 0 64 0'],
      ['mc_inventory', '石头 ×64'],
      ['mc_world', '主世界 白天'],
      ['mc_chat', '聊天一行'],
      ['mc_cursor', '光标 10 20'],
    ];
    for (const [name, expected] of cases) {
      const result = await call(tool, name, {}, session);
      assert.equal(result.content[0].text, expected);
    }
    const help = await call(tool, 'mc_help', { prefix: 'ctl' }, session);
    assert.equal(help.content[0].text, 'ctl 帮助');
    assert.equal(mc.requests.at(-1).url, '/ctl/');
    assert.equal(mc.requests.at(-1).method, 'GET');
  } finally {
    await mc.close();
  }
});

test('mc_status 汇总接口和世界状态，mc_world 空响应有占位文案', async () => {
  const mc = await fakeMc({ headUnavailable: ['ka'], emptyPaths: ['/aif/world'] });
  try {
    const tool = runtime(mc.url);
    const { session } = sessionStub();
    const status = await call(tool, 'mc_status', {}, session);
    assert.match(status.content[0].text, /reachable/);
    assert.match(status.content[0].text, /World: In world/);
    assert.match(status.content[0].text, /\/ka Kill Aura: unavailable/);
    assert.match(status.content[0].text, /\/ctl controls: available/);
    assert.match(status.content[0].text, /Interface index:/);
    const world = await call(tool, 'mc_world', {}, session);
    assert.equal(world.content[0].text, '(No world status received)');
  } finally {
    await mc.close();
  }
});

test('mc_status 把 /aif/info 的 409 识别为未进入世界', async () => {
  const mc = await fakeMc({
    failures: { '/aif/info': { status: 409, body: '客户端没在世界里' } },
  });
  try {
    const tool = runtime(mc.url);
    const { session } = sessionStub();
    const status = await call(tool, 'mc_status', {}, session);
    assert.match(status.content[0].text, /World: Not in world/);
  } finally {
    await mc.close();
  }
});

test('命令类便利工具向 /op 和 /bt 发送正确请求体', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session } = sessionStub();
    const cases = [
      ['mc_craft', { item: 'stone' }, '/op/', 'craft stone 1', '合成了 1 个'],
      ['mc_craft', { item: 'minecraft:torch', amount: 16 }, '/op/', 'craft minecraft:torch 16', '合成了 1 个'],
      ['mc_hotbar', { item: 'torch' }, '/op/', 'inventory torch 1', '已换到快捷栏'],
      ['mc_hotbar', { item: 'torch', slot: 9 }, '/op/', 'inventory torch 9', '已换到快捷栏'],
      ['mc_furnace', { action: 'put', slot: 'raw', item: 'raw_iron', amount: 8 }, '/op/', 'furnace put raw raw_iron 8', '熔炉操作完成'],
      ['mc_furnace', { action: 'get', slot: 'product' }, '/op/', 'furnace get product 1', '熔炉操作完成'],
      ['mc_chest', { action: 'put', item: 'cobblestone', amount: 64 }, '/op/', 'chest put cobblestone 64', '箱子操作完成'],
      ['mc_chest', { action: 'get', item: 'iron_ingot' }, '/op/', 'chest get iron_ingot 1', '箱子操作完成'],
      ['mc_look', { axis: 'yaw', angle: '~-20' }, '/op/', 'look yaw ~-20', '已转向'],
      ['mc_place', {}, '/op/', 'place', '放置完成'],
      ['mc_interact', { action: 'list' }, '/op/', 'interact list 15', '交互完成'],
      ['mc_interact', { action: 'list', radius: 20 }, '/op/', 'interact list 20', '交互完成'],
      ['mc_interact', { action: 'use', index: 3 }, '/op/', 'interact 3', '交互完成'],
      ['mc_interact', { action: 'block', x: 120, y: 64, z: -3 }, '/op/', 'interact block 120 64 -3', '交互完成'],
      ['mc_interact', { action: 'entity', id: 42 }, '/op/', 'interact entity 42', '交互完成'],
      ['mc_baritone', { command: 'goal 0 64 0' }, '/bt/', 'goal 0 64 0', 'Baritone 已接受'],
    ];
    for (const [name, args, path, body, expected] of cases) {
      const result = await call(tool, name, args, session);
      const request = mc.requests.at(-1);
      assert.equal(request.method, 'POST', name);
      assert.equal(request.url, path, name);
      assert.equal(request.body, body, name);
      assert.equal(result.content[0].text, expected, name);
    }
  } finally {
    await mc.close();
  }
});

test('便利工具拒绝非法值和多余参数，不发出请求', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session } = sessionStub();
    const cases = [
      ['mc_help', { prefix: 'nope' }, /prefix must be/],
      ['mc_help', {}, /prefix must be/],
      ['mc_player', { extra: 1 }, /Unsupported parameters/],
      ['mc_craft', {}, /item must not be empty/],
      ['mc_craft', { item: 'stone', amount: 0 }, /amount must be/],
      ['mc_craft', { item: 'stone', extra: 1 }, /Unsupported parameters/],
      ['mc_hotbar', { item: 'torch', slot: 10 }, /slot must be/],
      ['mc_furnace', { action: 'put', slot: 'product', item: 'coal' }, /slot must be/],
      ['mc_furnace', { action: 'put', slot: 'raw' }, /item must not be empty/],
      ['mc_furnace', { action: 'get', slot: 'raw', item: 'coal' }, /does not accept item/],
      ['mc_look', { axis: 'roll', angle: '0' }, /axis must be/],
      ['mc_look', { axis: 'yaw', angle: '~ -1' }, /angle must not contain whitespace/],
      ['mc_interact', { action: 'walk' }, /action must be/],
      ['mc_interact', { action: 'list', radius: 21 }, /radius must be/],
      ['mc_interact', { action: 'list', index: 1 }, /action=list does not accept index/],
      ['mc_interact', { action: 'use' }, /index must not be empty/],
      ['mc_interact', { action: 'block', x: 1, y: 2 }, /z must not be empty/],
      ['mc_interact', { action: 'entity', id: 0 }, /id must be/],
      ['mc_baritone', { command: '  ' }, /command must not be empty/],
      ['mc_killaura', { action: 'config' }, /requires at least one/],
      ['mc_killaura', { action: 'config', config: { bad: 1 } }, /does not accept field/],
      ['mc_killaura', { action: 'config', config: { range: '3' } }, /must be a number/],
      ['mc_killaura', { action: 'config', config: { targetPlayers: 'yes' } }, /config.targetPlayers must be a boolean/],
      ['mc_killaura', { action: 'config', config: { denyTargets: [1] } }, /config.denyTargets must be an array of strings/],
      ['mc_killaura', { action: 'config', config: { rotation: 'invalid' } }, /config.rotation must be one of/],
      ['mc_killaura', { action: 'state', config: { range: 3 } }, /config can only/],
    ];
    for (const [name, args, pattern] of cases) {
      await assert.rejects(call(tool, name, args, session), pattern, name);
    }
    assert.equal(mc.requests.length, 0);
  } finally {
    await mc.close();
  }
});

test('mc_control、mc_eat、mc_mine 异步提交并返回后台结果', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session, jobs } = sessionStub();

    const control = await call(tool, 'mc_control', { command: 'W 500' }, session);
    assert.match(control.content[0].text, /Submitted mc_control/);
    assert.equal(control.meta.async, true);
    const controlJob = jobs.get(control.meta.jobId);
    const controlResult = await controlJob.promise;
    assert.equal(mc.requests.at(-1).body, 'W 500');
    assert.equal(mc.requests.at(-1).url, '/ctl/');
    assert.match(controlResult.content[0].text, /Accepted 1 actions: W 500/);

    const eat = await call(tool, 'mc_eat', { amount: 3 }, session);
    assert.match(eat.content[0].text, /Submitted mc_eat/);
    const eatResult = await jobs.get(eat.meta.jobId).promise;
    assert.equal(mc.requests.at(-1).body, 'eat 3');
    assert.equal(eatResult.content[0].text, '吃完了');

    const mine = await call(tool, 'mc_mine', {}, session);
    assert.match(mine.content[0].text, /Submitted mc_mine/);
    const mineResult = await jobs.get(mine.meta.jobId).promise;
    assert.equal(mc.requests.at(-1).body, 'mine');
    assert.equal(mineResult.content[0].text, '挖完了');
  } finally {
    await mc.close();
  }
});

test('异步便利工具先校验参数，失败时不创建任务', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session, jobs } = sessionStub();
    await assert.rejects(call(tool, 'mc_control', { command: '  ' }, session), /command must not be empty/);
    await assert.rejects(call(tool, 'mc_eat', { amount: 0 }, session), /amount must be/);
    await assert.rejects(call(tool, 'mc_mine', { extra: 1 }, session), /Unsupported parameters/);
    assert.equal(jobs.size, 0);
    assert.equal(mc.requests.length, 0);
  } finally {
    await mc.close();
  }
});

test('mc_killaura 读取状态、发送开关请求并转发 JSON 配置', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session } = sessionStub();
    const state = await call(tool, 'mc_killaura', { action: 'state' }, session);
    assert.match(state.content[0].text, /"enabled": false/);
    assert.equal(mc.requests.at(-1).method, 'GET');
    assert.equal(mc.requests.at(-1).url, '/ka/state');

    await call(tool, 'mc_killaura', { action: 'toggle' }, session);
    assert.equal(mc.requests.at(-1).method, 'POST');
    assert.equal(mc.requests.at(-1).url, '/ka/toggle');

    const config = await call(tool, 'mc_killaura', {
      action: 'config',
      config: { range: 4.5, denyTargets: ['zombie'] },
    }, session);
    const request = mc.requests.at(-1);
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/ka/config');
    assert.equal(request.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(request.body), { range: 4.5, denyTargets: ['zombie'] });
    assert.match(config.content[0].text, /"range": 4.5/);
  } finally {
    await mc.close();
  }
});

test('mc_screenshot 保存 PNG 并返回尺寸和图片块', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session, saveCalls } = sessionStub();
    const result = await call(tool, 'mc_screenshot', {}, session);
    assert.equal(saveCalls.length, 1);
    assert.equal(saveCalls[0].mimeType, 'image/png');
    assert.deepEqual(saveCalls[0].data, PNG);
    assert.equal(result.content[0].type, 'text');
    assert.match(result.content[0].text, /Current frame captured/);
    assert.match(result.content[0].text, /2×3/);
    assert.deepEqual(result.content[1], {
      type: 'image',
      assetId: 'asset-1',
      mimeType: 'image/png',
      bytes: PNG.length,
    });
  } finally {
    await mc.close();
  }
});

test('便利工具的非 2xx 响应变成可读错误，截图失败不保存图片', async () => {
  const mc = await fakeMc({
    failures: {
      '/aif/info': { status: 409, body: '客户端没在世界里' },
      '/ctl/prtsc': { status: 500, body: '截图失败' },
    },
  });
  try {
    const tool = runtime(mc.url);
    const { session, saveCalls } = sessionStub();
    await assert.rejects(
      call(tool, 'mc_player', {}, session),
      /HTTP 409.*客户端没在世界里/s,
    );
    await assert.rejects(
      call(tool, 'mc_screenshot', {}, session),
      /HTTP 500.*截图失败/s,
    );
    assert.equal(saveCalls.length, 0);
  } finally {
    await mc.close();
  }
});

test('取消信号会中止同步便利工具请求', async () => {
  const server = createServer((_request, response) => {
    setTimeout(() => send(response, 200, '迟到'), 500);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const mc = {
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  try {
    const tool = runtime(mc.url);
    const { session } = sessionStub();
    const controller = new AbortController();
    const pending = call(tool, 'mc_player', {}, session, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending, (error) => error?.name === 'AbortError');
  } finally {
    await mc.close();
  }
});

test('mc_lua_control stop 对其他异步任务 id 给出明确拒绝', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session, jobs } = sessionStub();
    const controller = new AbortController();
    jobs.set('control1', {
      id: 'control1',
      name: 'mc_control',
      controller,
      promise: Promise.resolve(),
    });
    await assert.rejects(
      call(tool, 'mc_lua_control', { id: 'control1', action: 'stop' }, session),
      /Job control1 is mc_control.*cannot be stopped with mc_lua_control/,
    );
    await assert.rejects(
      call(tool, 'mc_lua_control', { id: 'missing1', action: 'stop' }, session),
      /There is no running mc_run_lua job/,
    );
    assert.equal(controller.signal.aborted, false);
  } finally {
    await mc.close();
  }
});

test('会话按任务类型区分 mc_run_lua 与其他异步任务', async () => {
  const session = Object.create(AgentSession.prototype);
  session.jobs = new Map();
  const controlController = new AbortController();
  const luaController = new AbortController();
  session.jobs.set('control1', {
    name: 'mc_control',
    controller: controlController,
    promise: Promise.resolve(),
  });
  session.jobs.set('lua1', {
    name: 'mc_run_lua',
    controller: luaController,
    promise: Promise.resolve(),
  });
  assert.deepEqual(await session.stopLuaJob('control1'), {
    stopped: false,
    reason: 'other',
    name: 'mc_control',
  });
  assert.equal(controlController.signal.aborted, false);
  assert.deepEqual(await session.stopLuaJob('lua1'), {
    stopped: true,
    name: 'mc_run_lua',
  });
  assert.equal(luaController.signal.aborted, true);
  assert.deepEqual(await session.stopLuaJob('missing'), {
    stopped: false,
    reason: 'missing',
  });
});
