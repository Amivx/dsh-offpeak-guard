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
    useState: () => [[], (value) => { groups = value; }],
    useEffect: (effect) => effect(),
  };
  const window = { __ModuleLoader__: { load(module) { client = module.factory(() => react); } } };
  runInNewContext(source.replace('inject: [', 'postAction, useCatalog, inject: ['), { window, fetch });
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
