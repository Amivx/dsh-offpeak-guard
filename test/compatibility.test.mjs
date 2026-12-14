import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import semver from 'semver';

test('DSH app-boot compatibility includes supported release candidates', () => {
  const { engines } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const accepts = (version) => semver.satisfies(version, engines.dsh, { includePrerelease: true });
  for (const version of ['0.2.1-rc.2', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0', '0.3.9']) {
    assert.ok(accepts(version), version);
  }
  for (const version of ['0.2.1-rc.1', '0.4.0-rc.1', '0.4.0']) assert.ok(!accepts(version), version);
});

// Expose the closure only inside the test VM, keeping the client module API unchanged.
function loadClient(fetch) {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  let client;
  let groups;
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat(Infinity) }),
    useState: (initial) => [initial, (value) => { groups = value; }],
    useEffect: (effect) => effect(),
  };
  const window = { __ModuleLoader__: { load(module) { client = module.factory(() => react); } } };
  runInNewContext(source.replace('inject: [', 'postAction, useCatalog, SettingsPanel, sharedStatus, loadSharedStatus, inject: ['), { window, fetch });
  return { client, groups: () => groups };
}

test('catalog prefers models.catalog and supports session.modelCatalog on older hosts', async () => {
  for (const modern of [true, false]) {
    const { client, groups } = loadClient();
    const expected = [{ id: 'deepseek', models: [{ id: 'test' }] }];
    const remote = { session: { modelCatalog: async () => ({ groups: modern ? [] : expected }) } };
    if (modern) remote.models = { catalog: async () => ({ ok: true, value: { groups: expected } }) };
    client.useCatalog({ remote }, true);
    await new Promise(setImmediate);
    assert.equal(groups(), expected);
  }
});

test('actions use same-origin credentials and propagate authentication failures', async () => {
  const body = { action: 'pauseMode', mode: 'pause-now' };
  const { client } = loadClient(async (url, init) => {
    assert.equal(url, '/plugins/dsh-offpeak-guard/action');
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(init.body), body);
    return { ok: false, status: 401, text: async () => 'unauthorized' };
  });
  await assert.rejects(client.postAction(body), /HTTP 401/);
});

test('Cordis resolves the optional namespace without touching an un-injected property', async () => {
  const { client, groups } = loadClient();
  const remote = {
    get models() { throw new Error('cannot get property "remote.models" without inject'); },
    session: { modelCatalog: async () => ({ groups: [] }) },
  };
  const expected = [{ id: 'provider', name: 'Provider', models: [{ id: 'm', name: 'Model' }] }];
  const value = { default: { provider: 'provider', model: 'm' }, routableProviders: ['provider'], groups: expected, failures: [] };
  const ctx = { remote, get: (key) => key === 'remote.models' ? { catalog: async () => ({ ok: true, value }) } : undefined };
  client.useCatalog(ctx, true);
  await new Promise(setImmediate);
  assert.equal(groups(), expected);
  assert.ok(!client.inject.includes('remote.models'));
  client.useCatalog({ remote, get: () => undefined }, true);
  await new Promise(setImmediate);
  assert.equal(groups().length, 0);
});

test('settings targets map keys for two sessions sharing a model and awaits a queued paged reload', async () => {
  const snapshot = {
    sessions: { first: { id: 'same', exempt: false }, second: { id: 'same', exempt: false } },
    exemptSessions: [], exemptModels: ['same'], modelRules: { 'p/same': true },
  };
  const actions = [];
  const { client } = loadClient(async (url, init) => {
    const body = JSON.parse(init.body);
    actions.push(body);
    snapshot.sessions[body.sessionId].exempt = body.exempt;
    snapshot.exemptSessions = body.exempt ? [{ sessionId: body.sessionId }] : [];
    return { ok: true, text: async () => JSON.stringify({ ok: true, result: body }) };
  });
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let reads = 0;
  const ctx = { remote: {
    $host: { home: 'C:/test' },
    session: { list: async () => ({ ok: true, value: { items: [
      { sessionId: 'first', agentAvailable: true, updatedAt: 1, running: false, blank: false },
    ] } }) },
    workspaceFiles: { async read(id, path, range) {
      assert.equal(id, 'first');
      assert.equal(path, 'C:/test/.dsh/offpeak-guard/status.json');
      const offset = range.offset ?? 1;
      const text = JSON.stringify(snapshot, null, 2).split('\n');
      if (++reads === 1) await pending;
      const page = offset === 1 ? text.slice(0, 1) : text.slice(1);
      return { ok: true, value: { text: page.join('\n'), offset, lines: page.length,
        eof: offset > 1, version: 'v1', absolutePath: path } };
    } },
  } };
  client.sharedStatus.ctx = ctx;
  const render = (value) => {
    const panel = client.SettingsPanel({ ctx, snapshot: value, groups: [{ id: 'p', models: [{ id: 'same' }] }] });
    const inputs = {};
    function visit(node) {
      if (node?.type === 'label') inputs[node.props.key] = node.children[0].props;
      node?.children?.forEach(visit);
    }
    visit(panel);
    return inputs;
  };
  const rows = render(snapshot);
  assert.equal(rows['m:p/same'].checked, false);
  assert.equal(rows['m:p/same'].disabled, true);
  const initial = client.loadSharedStatus(ctx, true);
  await new Promise(setImmediate);
  let completed = false;
  const change = rows['s:second'].onChange({ target: { checked: true } }).then(() => { completed = true; });
  await new Promise(setImmediate);
  assert.equal(completed, false);
  release();
  await Promise.all([initial, change]);
  assert.equal(reads, 4);
  assert.deepEqual(actions, [{ action: 'exempt', sessionId: 'second', exempt: true }]);
  const refreshed = render(client.sharedStatus.snapshot);
  assert.equal(refreshed['s:first'].checked, false);
  assert.equal(refreshed['s:second'].checked, true);
  await refreshed['s:second'].onChange({ target: { checked: false } });
  assert.equal(render(client.sharedStatus.snapshot)['s:second'].checked, false);
});

test('non-JSON success pages are not accepted as mutation receipts', async () => {
  const { client } = loadClient(async () => ({ ok: true, status: 200, text: async () => '<html>' }));
  await assert.rejects(client.postAction({ action: 'exempt' }), /HTTP 200/);
});

test('client effects dispose all slot subscriptions and locale registrations', () => {
  const { client } = loadClient();
  const active = new Set();
  const cleanup = [];
  function register(key) {
    active.add(key);
    return () => active.delete(key);
  }
  client.apply({
    effect: (effect) => cleanup.push(effect()),
    locale: { register },
    slots: { inject: (_, mount) => mount(), register: (spec) => register(spec.name) },
  });
  assert.equal(active.size, 5);
  for (const dispose of cleanup.reverse()) dispose();
  assert.equal(active.size, 0);
});
