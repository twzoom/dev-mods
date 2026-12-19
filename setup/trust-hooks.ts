/** Trust only the installed dev-mods hooks that Codex itself identified and hashed. */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { codexAdapter } from '../dashboard/server/agents.ts';
import type { AppServer } from '../dashboard/server/codex.ts';

const files = new Map([
  ['agent-events@claude-mods', 'hooks/codex.json'],
  ['py-flow@claude-mods', 'hooks/hooks.json'],
]);
type Hook = {
  source: string; pluginId: string | null; sourcePath: string; key: string; currentHash: string; trustStatus: string;
};
type Listing = { data: { hooks: Hook[]; errors: { path: string; message: string }[] }[] };

async function inspect(server: Pick<AppServer, 'request'>, versions: Record<string, string>, home: string) {
  const { data } = await server.request('hooks/list', {}) as Listing;
  const hashesByKey = new Map<string, string>();
  const state: Record<string, { trusted_hash: string; trusted_content_hash: string }> = {};
  for (const [id, file] of files) {
    if (!Object.hasOwn(versions, id)) continue;
    const version = versions[id];
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Unexpected installed version for ${id}`);
    const path = resolve(home, 'plugins/cache/claude-mods', id.split('@')[0], version, file);
    const failure = data.flatMap(row => row.errors).find(error => resolve(error.path) === path);
    if (failure) throw new Error(`Could not load hooks for ${id}. ${failure.message}`);
    const hooks = data.flatMap(row => row.hooks).filter(h => h.source === 'plugin' && h.pluginId === id);
    if (!hooks.length) throw new Error(`Codex did not list hooks for ${id} ${version}`);
    for (const hook of hooks) {
      // Codex reports the hook definition and plugin content digests together, but stores them separately.
      const hashes = /^(sha256:[0-9a-f]{64})\/(sha256:[0-9a-f]{64})$/.exec(hook.currentHash);
      if (resolve(hook.sourcePath) !== path || !hook.key.startsWith(`${id}:${file}:`) || !hashes) {
        throw new Error(`Unexpected hook for ${id} ${version}`);
      }
      hashesByKey.set(hook.key, hook.currentHash);
      if (hook.trustStatus === 'modified' || hook.trustStatus === 'untrusted') {
        state[hook.key] = { trusted_hash: hashes[1], trusted_content_hash: hashes[2] };
      } else if (!['trusted', 'managed'].includes(hook.trustStatus)) throw new Error(`Unknown hook trust for ${id}`);
    }
  }
  return { state, hashesByKey };
}

export async function trustHooks(server: Pick<AppServer, 'request' | 'close'>, versions: Record<string, string>,
  home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  try {
    const { state: value, hashesByKey } = await inspect(server, versions, home);
    if (!Object.keys(value).length) return;
    await server.request('config/batchWrite', { edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }] });
    // Reopen to check what a new terminal will actually load.
    await server.close();
    const after = await inspect(server, versions, home);
    if (Object.keys(after.state).length || [...hashesByKey].some(([key, hash]) => after.hashesByKey.get(key) !== hash)) {
      throw new Error('Codex did not retain hook trust');
    }
  } finally { await server.close(); }
}

// import.meta.main is unavailable on Node 24.0 and 24.1.
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [, , path, inventory] = process.argv;
  try {
    await trustHooks(codexAdapter().appServer({ path }), JSON.parse(inventory));
    console.log('verified');
  } catch (error) {
    console.error(`Codex hook review failed. ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
