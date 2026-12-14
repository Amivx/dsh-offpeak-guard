/**
 * 会话被豁免时，立即投递该会话在峰时挂起的消息。
 * 其它会话的挂起消息保持不变；取消豁免不会重复投递。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import './isolated-home.mjs';

const { createGuard } = await import('../lib/guard.js');

test('豁免会话时立即发送该会话的挂起消息，其它会话不动', async () => {
  const root = mkdtempSync(join(process.cwd(), '.tmp-exempt-test-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  mkdirSync(join(root, 'offpeak-guard'), { recursive: true });

  const held = {
    version: 1,
    interrupted: [
      { id: 'paused-a', sessionId: 'session-a', title: 'A', at: 500, status: 'paused' },
    ],
    plans: [],
    heldMessages: [
      { id: 'held-b1', sessionId: 'session-b', title: 'B', content: [{ type: 'text', text: 'b1' }], at: 900, status: 'held' },
      { id: 'held-a1', sessionId: 'session-a', title: 'A', content: [{ type: 'text', text: 'a1' }], at: 1000, status: 'held' },
      { id: 'held-a2', sessionId: 'session-a', title: 'A', content: [{ type: 'text', text: 'a2' }], at: 2000, status: 'held' },
    ],
    exemptSessions: {},
    modelRules: {},
    settings: {},
    meta: {},
  };
  writeFileSync(join(root, 'offpeak-guard', 'state.json'), JSON.stringify(held), 'utf8');

  const prompts = [];
  const ctx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          async prompt(request) {
            prompts.push(request);
            return { accepted: true };
          },
          cancel() {
            return { accepted: true };
          },
        };
      }
      if (name === 'sessions') return { get: () => undefined };
      return undefined;
    },
    on: () => () => {},
    logger: { warn() {}, info() {}, error() {} },
  };
  const guard = createGuard(ctx, {
    enabled: true,
    preset: 'custom',
    holdMessages: true,
    timezone: 'Asia/Shanghai',
    peakWeekdays: [0, 1, 2, 3, 4, 5, 6],
    peakWindows: [{ start: '00:00', end: '23:59' }],
  });

  try {
    const result = await guard.setExempt('session-a', true);
    assert.equal(result.releasedHeld, 2);
    assert.deepEqual(
      prompts.map((request) => request.sessionId),
      ['session-a', 'session-a'],
    );
    assert.deepEqual(
      prompts.map((request) => request.content[0].text),
      ['a1', 'a2'],
    );

    const state = JSON.parse(readFileSync(join(root, 'offpeak-guard', 'state.json'), 'utf8'));
    const byId = Object.fromEntries(state.heldMessages.map((item) => [item.id, item]));
    assert.equal(byId['held-a1'].status, 'delivered');
    assert.equal(byId['held-a2'].status, 'delivered');
    assert.equal(byId['held-a1'].deliveredBy, 'exempt');
    assert.equal(byId['held-b1'].status, 'held');
    const paused = state.interrupted.find((item) => item.id === 'paused-a');
    assert.equal(paused.status, 'resumed');
    assert.equal(paused.resumedBy, 'held-message');

    // 取消豁免不应再次投递
    await guard.setExempt('session-a', false);
    assert.equal(prompts.length, 2);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent exemptions wait for delivery and cannot edit an in-flight prompt', async (t) => {
  const root = mkdtempSync(join(process.cwd(), '.tmp-exempt-test-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const dir = join(root, 'offpeak-guard');
  mkdirSync(dir);
  const file = join(dir, 'state.json');
  writeFileSync(file, JSON.stringify({
    heldMessages: ['a', 'b'].map((sessionId) => ({
      id: 'held-' + sessionId, sessionId, content: [{ type: 'text', text: sessionId }], status: 'held',
    })),
  }));
  const calls = [];
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const controller = {
    async prompt(request) {
      calls.push(request.sessionId);
      started.resolve();
      await resume.promise;
      return { accepted: true };
    },
  };
  const guard = createGuard({ get: (key) => key === 'sessionController' ? controller : undefined });
  await assert.rejects(guard.setExempt('', true), /sessionId/);
  const first = guard.setExempt('a', true);
  await started.promise;
  await assert.rejects(guard.updateHeld('a', 'held-a', 'late'), /in progress/);
  await assert.rejects(guard.deleteHeld('a', 'held-a'), /in progress/);
  const second = guard.setExempt('b', true);
  await guard.setModelRule('p', 'm', false);
  resume.resolve();
  assert.deepEqual((await Promise.all([first, second])).map((entry) => entry.releasedHeld), [1, 1]);
  assert.deepEqual(calls, ['a', 'b']);
  const state = JSON.parse(readFileSync(file));
  assert.equal(state.modelRules['p/m'], false);
  assert.ok(state.heldMessages.every((entry) => entry.status === 'delivered'));
});

test('state file shares cold reads and reports write failures without poisoning the queue', async (t) => {
  const { StateFile, normalizeState } = await import('../lib/store.js');
  const root = mkdtempSync(join(process.cwd(), '.tmp-exempt-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'state.json');
  const store = new StateFile(file);
  writeFileSync(file, '{');
  await assert.rejects(store.read(), SyntaxError);
  writeFileSync(file, '{}');
  const [one, two] = await Promise.all([store.read(), store.read()]);
  assert.equal(one, two);
  rmSync(file);
  mkdirSync(file);
  await assert.rejects(store.write(one));
  rmSync(file, { recursive: true });
  await store.write(two);
  assert.deepEqual(JSON.parse(readFileSync(file)), two);
  const plans = Array.from({ length: 121 }, (_, index) => ({
    id: String(index), createdAt: 121 - index, status: 'done', sessionId: 's',
  }));
  assert.equal(normalizeState({ plans }).plans[0].id, '0');
});
