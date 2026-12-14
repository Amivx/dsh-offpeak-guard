/**
 * 设置路由的端到端接线测试（假 webServer + 假 connection，真 handler）。
 *
 * 验证点：
 *   - 宿主 `connection.requestRejection` 拒绝时，请求在进入业务逻辑前就被挡掉；
 *   - `connection` 缺失 / 抛错时失败关闭；
 *   - 放行后才轮到方法与路由校验；
 *   - 请求体超过 64 KiB 返回 413。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import './isolated-home.mjs';

// guard 的数据目录由 DSH_HOME 决定：指向临时目录，避免测试写用户的 state.json。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'opg-admission-'));

const { apply } = await import('../index.js');

const ACTION_URL = '/plugins/dsh-offpeak-guard/action';

function fakeReq({ method = 'POST', url = ACTION_URL, headers = {}, body = null } = {}) {
  return {
    method,
    url,
    headers,
    resume() {},
    async *[Symbol.asyncIterator]() {
      if (body !== null) yield Buffer.from(body, 'utf8');
    },
  };
}

function fakeRes() {
  const state = { status: 0, headers: {}, body: '', ended: false };
  const res = {
    get statusCode() {
      return state.status;
    },
    set statusCode(value) {
      state.status = value;
    },
    setHeader(name, value) {
      state.headers[name.toLowerCase()] = value;
    },
    end(chunk) {
      if (chunk !== undefined) state.body += String(chunk);
      state.ended = true;
    },
  };
  return { res, state };
}

/** 用最小 Context 跑 apply，返回真正的路由 handler。 */
function mount({ connection, services = {} } = {}) {
  let handler;
  const webCtx = {
    connection,
    webServer: {
      register(spec) {
        assert.equal(spec.auth, 'required');
        handler = spec.handler;
        return () => {};
      },
    },
    effect(fn) {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => {};
    },
  };
  const ctx = {
    get: (name) => services[name],
    inject: (deps, cb) => cb(webCtx),
    // 不启动 tick loop 与工具注册：本测试只关心路由。
    effect: () => () => {},
    tools: { register: () => () => {} },
  };
  apply(ctx, { enabled: false });
  assert.equal(typeof handler, 'function', '路由应当注册');
  return handler;
}

async function call(handler, { peer, ...reqOptions } = {}) {
  const { res, state } = fakeRes();
  await handler(fakeReq(reqOptions), res, peer);
  return state;
}

test('准入拒绝时直接回状态码，不进入业务逻辑', async () => {
  const seen = [];
  const handler = mount({
    connection: {
      requestRejection(request) {
        seen.push(request.headers);
        return 403;
      },
    },
  });
  const state = await call(handler, {
    headers: { host: '127.0.0.1:3080', origin: 'https://evil.example' },
    body: JSON.stringify({ action: 'pauseMode', mode: 'pause-now' }),
  });
  assert.equal(state.status, 403);
  assert.deepEqual(JSON.parse(state.body), { ok: false, error: 'unauthorized' });
  assert.deepEqual(seen, [{ host: '127.0.0.1:3080', origin: 'https://evil.example' }]);
});

test('没有 connection 服务时失败关闭', async () => {
  const handler = mount({});
  const state = await call(handler, { body: JSON.stringify({ action: 'pauseMode' }) });
  assert.equal(state.status, 403);
});

test('connection.requestRejection 抛错时失败关闭', async () => {
  const handler = mount({
    connection: {
      requestRejection() {
        throw new Error('auth unavailable');
      },
    },
  });
  const state = await call(handler, { body: JSON.stringify({ action: 'pauseMode' }) });
  assert.equal(state.status, 403);
});

test('放行后非 POST 仍按 404 处理', async () => {
  const handler = mount({ connection: { requestRejection: () => undefined } });
  const state = await call(handler, { method: 'GET' });
  assert.equal(state.status, 404);
});

test('放行的 pauseMode 请求返回 200', async () => {
  const handler = mount({ connection: { requestRejection: () => undefined } });
  const state = await call(handler, {
    body: JSON.stringify({ action: 'pauseMode', mode: 'finish-turn' }),
  });
  assert.equal(state.status, 200);
  assert.equal(JSON.parse(state.body).ok, true);
});

test('超过 64 KiB 的请求体返回 413', async () => {
  const handler = mount({ connection: { requestRejection: () => undefined } });
  const state = await call(handler, { body: 'x'.repeat(64 * 1024 + 1) });
  assert.equal(state.status, 413);
  assert.match(state.body, /too large/u);
});

test('准入先于体积检查：超限请求在未认证时仍是 403', async () => {
  const handler = mount({ connection: { requestRejection: () => 401 } });
  const state = await call(handler, { body: 'x'.repeat(64 * 1024 + 1) });
  assert.equal(state.status, 401);
});

test('0.3 requires a live owner peer and never overrides a legacy rejection', async () => {
  const handler = mount({ connection: {} });
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  for (const invalid of [undefined, {}, { principal: peer.principal },
    { ...peer, signal: AbortSignal.abort() }, { ...peer, principal: { kind: 'guest' } }]) {
    assert.equal((await call(handler, { peer: invalid })).status, 403);
  }
  const legacy = mount({ connection: { requestRejection: () => 401 } });
  assert.equal((await call(legacy, { peer })).status, 401);
  const body = JSON.stringify({ action: 'pauseMode', mode: 'pause-now' });
  assert.equal((await call(handler, { peer, body })).status, 200);
});

test('unload releases the route, tools, timer and agent listeners before reload', (t) => {
  const live = new Set();
  const track = (key) => {
    assert.ok(!live.has(key));
    live.add(key);
    return () => live.delete(key);
  };
  t.mock.method(globalThis, 'setInterval', () => track('timer'));
  t.mock.method(globalThis, 'clearInterval', (dispose) => dispose());
  const cleanup = [];
  const ctx = {
    get: () => undefined,
    on: track,
    inject: (deps, cb) => { if (deps.includes('webServer')) cb(ctx); },
    effect: (fn) => cleanup.push(fn()),
    tools: { register: (tool) => track(tool.name) },
    webServer: { register: (route) => track(route.path) },
    connection: {},
  };
  for (let i = 0; i < 2; i++) {
    apply(ctx, { enabled: false, holidaySource: 'builtin' });
    assert.equal(live.size, 9);
    for (const dispose of cleanup.splice(0).reverse()) dispose();
    assert.equal(live.size, 0);
  }
});

test('live owner actions publish actual session keys, rules, settings and edited held messages', async () => {
  const dir = join(process.env.DSH_HOME, 'offpeak-guard');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    interrupted: [{ id: 'wait', sessionId: 's2', status: 'waiting-children' }],
    heldMessages: ['edit', 'delete'].map((id) => ({
      id, sessionId: 's1', status: 'held', content: [{ type: 'text', text: 'old' }],
    })),
  }));
  const agents = ['s1', 's2'].map((id) => ({
    id, status: 'idle', session: { header: { id, cwd: 'C:/test' },
      requestHeader: () => ({ config: { provider: 'p', model: 'same' } }) },
  }));
  const handler = mount({ connection: {}, services: { agents: { list: () => agents } } });
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const status = () => JSON.parse(readFileSync(join(dir, 'status.json')));
  const post = async (body, expected = 200) => {
    const response = await call(handler, { peer, body: JSON.stringify(body) });
    assert.equal(response.status, expected, response.body);
    return JSON.parse(response.body).result;
  };
  await post({ action: 'exempt', sessionId: 's2', exempt: true });
  assert.equal(status().sessions.s2.id, 'same');
  assert.equal(status().sessions.s2.exempt, true);
  assert.equal(status().sessions.s1.exempt, false);
  assert.equal(status().counts.waiting, 0);
  assert.deepEqual(status().exemptSessions.map((item) => item.sessionId), ['s2']);
  await post({ action: 'unexempt', sessionId: 's2' });
  assert.equal(status().sessions.s2.exempt, false);
  const rule = { action: 'model', provider: 'p', model: 'same' };
  assert.deepEqual(await post({ ...rule, peakPriced: false }), { key: 'p/same', value: false });
  await post({ ...rule, peakPriced: true });
  assert.equal(status().sessions.s1.peakPriced, true);
  await post({ ...rule, peakPriced: null });
  assert.deepEqual(status().modelRules, {});
  await post({ action: 'pauseMode', mode: 'finish-turn' });
  await post({ action: 'holdMessages', enabled: false });
  assert.equal(status().pauseMode, 'finish-turn');
  assert.equal(status().holdMessages, false);
  await post({ action: 'held:update', id: 'edit', sessionId: 's1', text: 'changed' });
  await post({ action: 'held:delete', id: 'delete', sessionId: 's1' });
  assert.equal(status().heldMessages.length, 1);
  assert.equal(status().heldMessages[0].content[0].text, 'changed');
  for (const body of [{ action: 'exempt', sessionId: '' }, { action: 'exempt', sessionId: 1 },
    { action: 'pauseMode' }, { action: 'holdMessages', enabled: 'false' }, rule,
    { action: 'held:update', sessionId: 's1', id: 'edit' }]) await post(body, 400);
});

test('owner revoked while the body is streaming cannot mutate settings', async () => {
  const controller = new AbortController();
  const peer = { principal: { kind: 'owner' }, signal: controller.signal };
  const handler = mount({ connection: {} });
  const req = fakeReq();
  req[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify({ action: 'holdMessages', enabled: true }));
    controller.abort();
  };
  const { res, state } = fakeRes();
  await handler(req, res, peer);
  assert.equal(state.status, 403);
});
