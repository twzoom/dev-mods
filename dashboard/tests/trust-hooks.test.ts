import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { trustHooks } from '../../setup/trust-hooks.ts';

const digests = { trusted_hash: 'sha256:' + 'a'.repeat(64), trusted_content_hash: 'sha256:' + 'b'.repeat(64) };
function hook(name: string, file: string) {
  const pluginId = name + '@claude-mods';
  return { source: 'plugin', pluginId, enabled: false, trustStatus: 'modified',
    sourcePath: resolve('plugins/cache/claude-mods', name, '1.0.0', file),
    key: `${pluginId}:${file}:stop:0:0`, currentHash: Object.values(digests).join('/') };
}
const events = hook('agent-events', 'hooks/codex.json');
const flow = hook('py-flow', 'hooks/hooks.json');
const versions = { [events.pluginId]: '1.0.0', [flow.pluginId]: '1.0.0' };

function fake(hooks: typeof flow[], reload = true, after = hooks, errors: { path: string; message: string }[] = []) {
  const writes: unknown[] = [];
  let closed = 0;
  return {
    writes, closes: () => closed,
    close: async () => { closed++; },
    request: async (method: string, params: unknown) => {
      if (method === 'hooks/list') {
        const fresh = closed && reload ? after.map(h => ({ ...h, trustStatus: 'trusted' })) : hooks;
        return { data: [{ hooks: fresh, errors }] };
      }
      assert.equal(method, 'config/batchWrite');
      writes.push(params);
      return {};
    },
  };
}

test('upserts only installed hook hashes and checks trust after reopening', async () => {
  const server = fake([events, { ...flow, trustStatus: 'untrusted' }, hook('another', 'hooks/hooks.json'),
    { ...flow, pluginId: 'py-flow@other' }, { ...flow, source: 'project', pluginId: '' }]);
  await trustHooks(server, versions, '.');
  assert.deepEqual(server.writes, [{ edits: [{ keyPath: 'hooks.state', mergeStrategy: 'upsert', value: {
    [events.key]: digests, [flow.key]: digests,
  } }] }]);
  assert.equal(server.closes(), 2);
});

test('skips absent plugins and unchanged hashes', async () => {
  const server = fake([events, { ...flow, trustStatus: 'trusted' }]);
  await trustHooks(server, { [flow.pluginId]: '1.0.0' }, '.');
  assert.deepEqual(server.writes, []);
});

test('rejects missing hooks, other versions, sources, keys and failed verification', async () => {
  for (const invalid of [{ source: 'user' }, { sourcePath: flow.sourcePath.replace('1.0.0', '0.9.0') },
    { key: events.key }, { currentHash: '' }, { pluginId: 'py-flow@other' }]) {
    const server = fake([events, { ...flow, ...invalid }]);
    await assert.rejects(trustHooks(server, versions, '.'));
    assert.deepEqual(server.writes, []);
    assert.equal(server.closes(), 1);
  }
  await assert.rejects(trustHooks(fake([events, flow], false), versions, '.'), /did not retain/);
});

test('a partial reload or changed content cannot confirm trust for the original hooks', async () => {
  const second = { ...flow, key: flow.key.replace('stop', 'pre_tool_use') };
  const original = [events, flow, second];
  for (const after of [[events, flow], [events, flow, { ...second, currentHash: second.currentHash.replace('bbb', 'ccc') }]]) {
    await assert.rejects(trustHooks(fake(original, true, after), versions, '.'), /did not retain/);
  }
  const broken = fake(original, true, original, [{ path: flow.sourcePath, message: 'invalid hook file' }]);
  await assert.rejects(trustHooks(broken, versions, '.'), /invalid hook file/);
  assert.deepEqual(broken.writes, []);
});

test('the Node CLI actually invokes the hook helper', () => {
  const script = fileURLToPath(new URL('../../setup/trust-hooks.ts', import.meta.url));
  const result = spawnSync(process.execPath, [script, 'unused', 'invalid JSON'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Codex hook review failed/);
});
