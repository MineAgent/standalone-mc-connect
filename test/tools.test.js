import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { McClients, McError } from '../src/mc/http.js';
import { ToolRuntime, ToolArgumentError } from '../src/tools/runtime.js';

const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.from([0, 0, 0, 2, 0, 0, 0, 3]),
]);

async function fakeMc() {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: request.method, url: request.url, body });
      if (request.url === '/aif/info') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: { x: 1, y: 2, z: 3 } }));
        return;
      }
      if (request.url === '/ctl/prtsc') {
        response.writeHead(200, { 'content-type': 'image/png' });
        response.end(PNG);
        return;
      }
      if (request.url === '/evt/') {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('chat message\nplayer_hurt health\n');
        return;
      }
      if (request.url === '/op/bad') {
        response.writeHead(409, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('客户端没在世界里');
        return;
      }
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() {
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

function sessionStub({ images = [], logs = [], contexts = [], askResult = [] } = {}) {
  const jobs = new Map();
  const saveCalls = [];
  const session = {
    id: 's',
    jobs,
    log: {
      saveImage(data, mimeType) {
        saveCalls.push({ data, mimeType });
        const ref = {
          type: 'image',
          assetId: `00000000-0000-0000-0000-000000000000.png`,
          mimeType,
          bytes: data.length,
        };
        images.push(ref);
        return ref;
      },
    },
    startJob(name, runner) {
      const id = `job-${jobs.size + 1}`;
      const controller = new AbortController();
      const promise = runner(controller.signal, id).then((result) => {
        images.push(result);
        return result;
      });
      const job = { id, name, promise, controller };
      jobs.set(id, job);
      return job;
    },
    startWaitJob(ms) {
      return this.startJob('wait', async () => ({ content: [{ type: 'text', text: `等待 ${ms}` }] }));
    },
    appendLog(entry) { logs.push(entry); },
    injectContext(source, content) { contexts.push({ source, content }); },
    async askUser() { return askResult; },
  };
  return { session, saveCalls };
}

test('mc_request 异步返回回执，完成结果可从后台任务取得', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session } = sessionStub();
    const result = await tool.execute('mc_request', { endpoint: '/aif/info' }, {
      session,
      callId: 'call-1',
      signal: new AbortController().signal,
    });
    assert.match(result.content[0].text, /Submitted mc_request/);
    const job = session.jobs.get(result.meta.jobId);
    const completed = await job.promise;
    assert.match(completed.content[0].text, /"x":1/);
    assert.equal(mc.requests[0].method, 'GET');
  } finally {
    await mc.close();
  }
});

test('mc_request 的图片结果保存为会话图片并带引用', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const images = [];
    const { session, saveCalls } = sessionStub({ images });
    const result = await tool.execute('mc_request', { endpoint: '/ctl/prtsc' }, {
      session,
      callId: 'call-1',
      signal: new AbortController().signal,
    });
    const job = session.jobs.get(result.meta.jobId);
    const completed = await job.promise;
    assert.equal(saveCalls.length, 1);
    assert.equal(saveCalls[0].mimeType, 'image/png');
    assert.equal(completed.content.some((block) => block.type === 'image'), true);
  } finally {
    await mc.close();
  }
});

test('mc_request 拒绝完整 URL 和非 2xx 结果可在后台任务中看到错误', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session } = sessionStub();
    await assert.rejects(
      tool.execute('mc_request', { endpoint: 'http://example.com/' }, {
        session,
        callId: 'c',
        signal: new AbortController().signal,
      }),
      (error) => error instanceof McError,
    );
    const result = await tool.execute('mc_request', { endpoint: '/op/bad', method: 'POST', body: 'x' }, {
      session,
      callId: 'c',
      signal: new AbortController().signal,
    });
    const job = session.jobs.get(result.meta.jobId);
    await assert.rejects(job.promise, /HTTP 409/);
  } finally {
    await mc.close();
  }
});

test('mc_run_lua 后台执行并返回结果，stderr/print 走日志', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const logs = [];
    const { session } = sessionStub({ logs });
    const result = await tool.execute('mc_run_lua', {
      script: 'print("hello-log"); return {answer = 42}',
    }, {
      session,
      callId: 'call-lua',
      signal: new AbortController().signal,
    });
    const job = session.jobs.get(result.meta.jobId);
    const completed = await job.promise;
    assert.match(completed.content[0].text, /42/);
    assert.equal(logs.some((entry) => /hello-log/.test(entry.text)), true);
  } finally {
    await mc.close();
  }
});

test('Lua 多断点、单步、动态控制、循环命中与局部变量保留', { timeout: 5000 }, async t => {
  const tool = runtime('http://localhost');
  const { session } = sessionStub();
  let notify;
  const next = () => new Promise(resolve => { notify = resolve; });
  let paused = next();
  session.injectContext = () => notify();
  const call = (name, args) => tool.execute(name, args, { session });
  const checkpoints = ['a', 'b', 'c', 'd'].map(name => ({ name }));
  await assert.rejects(call('mc_run_lua', { script: 'return 1', checkpoints, breakpoints: ['e'] }), /Undeclared/);
  assert.equal(session.jobs.size, 0);
  const { meta: { jobId: id } } = await call('mc_run_lua', {
    checkpoints, breakpoints: ['a', 'c'],
    script: `local x = 40; checkpoint('a'); checkpoint('b');
      for i=1,2 do x=x+1; checkpoint('c',{x=x}) end; checkpoint('d'); return x`,
  });
  const job = session.jobs.get(id);
  t.after(() => job.controller.abort());
  const status = async () => JSON.parse((await call('mc_lua_status', { id })).content[0].text);
  const control = (action, checkpoint) => call('mc_lua_control', { id, action, checkpoint });
  for (const [name, action] of [['a', 'resume'], ['c', 'resume'], ['c', 'step'], ['d', 'resume']]) {
    await Promise.race([paused, job.promise.then(r => { throw Error(r.content[0].text); })]);
    const state = await status();
    assert.equal(state.status, 'paused');
    assert.equal(state.last_checkpoint.name, name);
    if (name === 'a') {
      await control('set_breakpoint', 'b');
      await control('remove_breakpoint', 'b');
      await assert.rejects(call('mc_lua_control', { id, action, data: {} }), /Expected only/);
    }
    if (name === 'd') {
      assert.deepEqual(state.history.map(h => h.name), ['a', 'b', 'c', 'c', 'd']);
      assert.equal(state.history[3].data.x, 42);
      assert.equal(state.history[3].hit, 2);
      await control('clear_breakpoints');
      assert.deepEqual((await status()).breakpoints, []);
    }
    paused = next();
    await control(action);
  }
  assert.match((await job.promise).content[0].text, /Return value:\n42/);
});

test('get_mc_event_types 读取本地事件目录，无法连接时退回已知类型', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session } = sessionStub();
    const result = await tool.execute('get_mc_event_types', {}, {
      session,
      callId: 'c',
      signal: new AbortController().signal,
    });
    assert.match(result.content[0].text, /chat message/);
    assert.match(result.content[0].text, /player_hurt health/);
  } finally {
    await mc.close();
  }
  const unavailable = runtime('http://127.0.0.1:1');
  const { session } = sessionStub();
  const fallback = await unavailable.execute('get_mc_event_types', {}, {
    session,
    callId: 'c',
    signal: new AbortController().signal,
  });
  assert.match(fallback.content[0].text, /Known event types/);
});

test('wait 的回执 id 与后台任务对应，非法时长不提交', async () => {
  const mc = await fakeMc();
  try {
    const tool = runtime(mc.url);
    const { session } = sessionStub();
    await assert.rejects(
      tool.execute('wait', { waitMs: 0 }, { session, callId: 'c', signal: new AbortController().signal }),
      (error) => error instanceof ToolArgumentError,
    );
    const result = await tool.execute('wait', { waitMs: 20 }, {
      session,
      callId: 'c',
      signal: new AbortController().signal,
    });
    assert.equal(session.jobs.has(result.meta.jobId), true);
    const job = session.jobs.get(result.meta.jobId);
    const completed = await job.promise;
    assert.match(completed.content[0].text, /等待 20/);
  } finally {
    await mc.close();
  }
});
