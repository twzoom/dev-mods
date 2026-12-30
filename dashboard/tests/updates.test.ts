import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adapters, type System } from '../server/agents.ts';
import { fillAgents, pluginState, pluginStep, publishedReader, Updates } from '../server/updates.ts';
import { loadSettings, saveSettings } from '../server/settings.ts';
import { busyWith } from '../server/start.ts';
import { Threads } from '../server/threads.ts';
import type { AppServer } from '../server/codex.ts';
import { inboxItems } from '../server/inbox.ts';
import { GitHub } from '../server/github.ts';
import type { ToolId, UpdateRecord } from '../types.ts';

const HOUR = 3600_000;
const system: System = {
  platform: 'darwin', env: { PATH: '/bin' }, realpath: path => path,
  exists: path => ['/bin/claude', '/bin/agy', '/bin/uv'].includes(path),
};

type Temporary = { after: (callback: () => Promise<void>) => void };

/** Removed after every test has closed what uses them: a second instance can share a folder. */
const folders: string[] = [];
after(async () => {
  for (const path of folders) await rm(path, { recursive: true, force: true });
});

async function fixture(t: Temporary, options: { directory?: string; start?: number } = {}) {
  let directory = options.directory;
  if (!directory) {
    const made = await mkdtemp(join(tmpdir(), 'updates-'));
    folders.push(made);
    directory = made;
  }
  const machine = {
    now: options.start ?? 1000 * HOUR, versions: { claude: '1.0.0', agy: '2.0.0' } as Record<string, string>,
    next: { claude: '1.1.0' } as Record<string, string>, failing: '', busy: false,
    plugins: [] as (ToolId[] | undefined)[], broken: {} as Partial<Record<ToolId, string>>, calls: [] as string[],
  };
  const run = async ([path, ...args]: string[]) => {
    const name = path.split('/').pop()!;
    machine.calls.push([name, ...args].join(' '));
    if (args[0] === 'update') {
      if (machine.failing === name) return { stdout: '', stderr: 'offline', exitCode: 1 };
      machine.versions[name] = machine.next[name] ?? machine.versions[name];
    }
    const listing = name === 'agy' ? '[{"name":"py-flow","version":"0.1.0"}]' : '[{"id":"py-flow@claude-mods","version":"0.2.0"}]';
    return { stdout: args[0] === 'plugin' ? listing : machine.versions[name], stderr: '', exitCode: 0 };
  };
  const updates = new Updates({
    directory, checkout: directory, context: { run, system }, adapters: adapters(directory),
    working: host => machine.busy && host === 'claude',
    plugins: async tools => { machine.plugins.push(tools); return { ...machine.broken }; },
    published: async () => ({ 'py-flow': '0.2.0' }),
    now: () => machine.now, poll: 5,
  });
  t.after(() => updates.close());
  const log = async () => (await readFile(join(directory, 'updates.jsonl'), 'utf8')).trim().split('\n')
    .map(line => JSON.parse(line) as UpdateRecord);
  const enable = async () => {
    await fillAgents(directory, directory, ['claude', 'antigravity']);
    await updates.load();
    await updates.refresh();
  };
  return { directory, machine, updates, log, enable };
}

test('fills agents on first run', async t => {
  const { directory } = await fixture(t);
  await fillAgents(directory, directory, ['codex']);
  assert.deepEqual((await loadSettings(directory, directory)).agents, { codex: { enabled: true } });
  await fillAgents(directory, directory, ['claude']);
  assert.deepEqual((await loadSettings(directory, directory)).agents, { codex: { enabled: true } });
});

test('logs each run', async t => {
  const { machine, updates, log, enable } = await fixture(t);
  await enable();
  await updates.tick();
  const at = machine.now;
  assert.deepEqual(await log(), [
    { v: 1, at, trigger: 'daily', tool: 'claude', full: true, before: '1.0.0', after: '1.1.0', ok: true },
    { v: 1, at, trigger: 'daily', tool: 'antigravity', full: true, before: '2.0.0', after: '2.0.0', ok: true },
  ]);
  assert.deepEqual(machine.plugins, [['claude', 'antigravity']]);
  const { rows, nextRun } = updates.state();
  assert.deepEqual(rows.map(row => [row.id, row.state, row.version]),
    [['claude', 'on', '1.1.0'], ['codex', 'missing', undefined], ['antigravity', 'on', '2.0.0']]);
  assert.equal(nextRun, at + 24 * HOUR);
});

test('never downgrades', async t => {
  const { machine, updates, log, enable } = await fixture(t);
  await enable();
  machine.next.claude = '0.9.0';
  await updates.run({ tools: ['claude'], trigger: 'manual' });
  assert.equal((await log())[0].error, 'downgraded from 1.0.0 to 0.9.0');
});

test('skips a working CLI and retries in an hour', async t => {
  const { directory, machine, updates, log, enable } = await fixture(t);
  await enable();
  machine.busy = true;
  await updates.tick();
  assert.equal((await log())[0].skipped, 'a session is working');
  assert.equal(updates.state().rows[0].retryAt, machine.now + HOUR);
  assert.deepEqual(machine.plugins, [['antigravity']]);
  machine.busy = false;
  machine.now += HOUR - 1;
  await updates.tick();
  assert.equal((await log()).length, 2);
  // A restart keeps the retry.
  const again = await fixture(t, { directory, start: machine.now + 1 });
  await again.updates.load();
  await again.updates.tick();
  const lines = await again.log();
  assert.deepEqual(lines.slice(2).map(line => [line.tool, line.ok, line.full]), [['claude', true, undefined]]);
});

test('catches up at start', async t => {
  const first = await fixture(t);
  await first.enable();
  await first.updates.tick();
  const soon = await fixture(t, { directory: first.directory, start: first.machine.now + 23 * HOUR });
  await soon.enable();
  await soon.updates.tick();
  assert.equal((await soon.log()).length, 2);
  const late = await fixture(t, { directory: first.directory, start: first.machine.now + 48 * HOUR });
  await late.enable();
  await late.updates.tick();
  assert.equal((await late.log()).length, 4);
});

test('failed run reaches the Inbox', async t => {
  const { directory, machine, updates, enable } = await fixture(t);
  await enable();
  machine.failing = 'claude';
  await updates.tick();
  const [item] = inboxItems({ repos: [], tools: updates.state() });
  assert.deepEqual([item.kind, item.place, item.title], ['update-failed', 'Update',
    'Claude Code update failed: claude update exited 1: offline']);
  // A skip afterwards keeps the failure.
  machine.busy = true;
  machine.now += HOUR;
  await updates.run({ tools: ['claude'], trigger: 'manual' });
  assert.equal(inboxItems({ repos: [], tools: updates.state() }).length, 1);
  machine.busy = false;
  const settings = await loadSettings(directory, directory);
  await saveSettings(directory, { ...settings, agents: {} }, directory);
  await updates.tick();
  assert.deepEqual(inboxItems({ repos: [], tools: updates.state() }), []);
  await saveSettings(directory, settings, directory);
  machine.failing = '';
  await updates.run({ tools: ['claude'], trigger: 'manual' });
  assert.deepEqual(inboxItems({ repos: [], tools: updates.state() }), []);
});

test('update requests', async t => {
  const { directory, updates, enable } = await fixture(t);
  await enable();
  assert.equal((await updates.request('codex')).status, 400);
  assert.equal((await updates.request('nope')).status, 400);
  const settings = await loadSettings(directory, directory);
  await saveSettings(directory, { ...settings, agents: { claude: { enabled: false }, antigravity: { enabled: true } } }, directory);
  assert.equal((await updates.request('claude')).status, 400);
  assert.equal((await updates.request('antigravity')).status, 202);
  assert.equal((await updates.request()).status, 409);
  while (updates.state().running) await new Promise(done => setTimeout(done, 5));
});

test('an update waits for a read in progress', async t => {
  const { machine, updates, enable } = await fixture(t);
  await enable();
  machine.calls.length = 0;
  const reading = updates.refresh();
  await updates.run({ tools: ['claude'], trigger: 'manual' });
  await reading;
  // The whole read comes first: it ends with Antigravity's plugin list.
  assert.ok(machine.calls.indexOf('claude update') > machine.calls.indexOf('agy plugin list --json'));
});

test('plugin match', async t => {
  assert.deepEqual(pluginState({ 'py-flow': '1' }, { 'py-flow': '1' }), { state: 'match' });
  assert.deepEqual(pluginState({ 'py-flow': '1', other: '3' }, { 'py-flow': '2' }),
    { state: 'differs', detail: 'py-flow 1, main has 2' });
  assert.deepEqual(pluginState({ other: '3' }, { 'py-flow': '2' }), { state: 'unknown' });
  assert.deepEqual(pluginState(undefined, undefined), { state: 'unknown' });
  const { updates, enable } = await fixture(t);
  await enable();
  assert.deepEqual(updates.state().rows.map(row => row.plugins.state), ['match', 'unknown', 'differs']);
});

test('the plugin step names what failed per CLI', async () => {
  const commands: string[][] = [];
  const step = pluginStep('/repo', async command => {
    commands.push(command);
    return { stdout: '', stderr: 'codex: offline\n', exitCode: 1 };
  }, system);
  assert.deepEqual(await step(['claude', 'codex']), { codex: 'offline' });
  assert.deepEqual(commands[0].slice(0, 5), ['/bin/uv', 'run', '--no-project', '--python', '>=3.14']);
  assert.deepEqual(commands[0].slice(6), ['--tool', 'claude', '--tool', 'codex']);
  assert.deepEqual(await step(), { codex: 'offline' });
  assert.deepEqual(commands[1].slice(6), [], 'as `just update`');
});

test('reads the versions on main from the origin repository', async t => {
  const { directory } = await fixture(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(directory, '.git'));
  await writeFile(join(directory, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/example/mods.git\n');
  const files: Record<string, string> = {
    '.claude-plugin/marketplace.json': '{"plugins":[{"name":"py-flow","source":"./plugins/py-flow"}]}',
    'plugins/py-flow/.claude-plugin/plugin.json': '{"version":"0.3.0"}',
  };
  const github = { file: async (repo: { owner: string }, path: string, ref: string) => {
    assert.deepEqual([repo.owner, ref], ['example', 'main']);
    return files[path];
  } } as unknown as GitHub;
  assert.deepEqual(await publishedReader(directory, async () => [], github)(), { 'py-flow': '0.3.0' });
});

test('published plugin reads respect the shared rate limit', async t => {
  const { directory } = await fixture(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(directory, '.git'));
  await writeFile(join(directory, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/example/mods.git\n');
  let calls = 0;
  let now = 1000;
  const github = new GitHub(() => async () => {
    calls++;
    return { stdout: now < 61000 ? 'HTTP/2 429 Limit\r\nRetry-After: 60\r\n\r\n{}'
      : `HTTP/2 200 OK\r\n\r\n${JSON.stringify({ content: Buffer.from('{"plugins":[]}').toString('base64') })}`,
      stderr: '', exitCode: now < 61000 ? 1 : 0 };
  }, () => now);
  const read = publishedReader(directory, async () => [], github);
  await assert.rejects(read());
  await assert.rejects(read(), /limit reached/);
  assert.equal(calls, 1);
  now = 61000;
  assert.deepEqual(await read(), {});
  assert.equal(calls, 2);
});

test('an update waits for a Codex agent that waits for the owner', async t => {
  const { directory } = await fixture(t);
  const listeners = new Map<string, (params: unknown) => void>();
  const server = { hold() {}, onExit() {}, onRequest() {}, on: (method: string, listener: (params: unknown) => void) => listeners.set(method, listener),
    request: async (method: string) => method === 'thread/start' ? { thread: { id: 'one' } } : { turn: { id: 'turn' } } };
  const threads = new Threads(async () => server as unknown as AppServer, directory);
  const working = busyWith({ working: query => query?.host === 'claude' }, threads);
  assert.deepEqual([working('claude'), working('codex')], [true, false]);
  const starting = threads.start({ cwd: directory, model: 'm', effort: 'high', prompt: 'p', name: 'orchard-7' });
  assert.equal(working('codex'), true);
  await starting;
  listeners.get('thread/status/changed')!({ threadId: 'one', status: { type: 'active', activeFlags: ['waitingOnApproval'] } });
  assert.equal(threads.list()[0].state, 'waiting');
  assert.equal(working('codex'), true);
  listeners.get('turn/completed')!({ threadId: 'one', turn: { id: 'turn', status: 'completed' } });
  assert.equal(working('codex'), false);
  await threads.close();
});

/** The checkout and process of a dashboard, with what happened to them. */
function owned(updates: Updates) {
  const own = { steps: [] as string[], waits: undefined as string | undefined, refuses: '', broken: '' };
  updates.own = {
    pull: async () => { own.steps.push('pull'); if (own.refuses) throw new Error(own.refuses); return { before: 'aaaaaaa', after: 'bbbbbbb' }; },
    build: async () => { own.steps.push('build'); if (own.broken) throw new Error(own.broken); },
    waits: () => own.waits,
    restart: async () => { own.steps.push('restart'); },
  };
  return own;
}

test('Update all pulls, updates every plugin, builds and then restarts', async t => {
  const { machine, updates, log, enable } = await fixture(t);
  await enable();
  const own = owned(updates);
  // Its CLI has to wait, but its plugins don't.
  machine.busy = true;
  await updates.run({ trigger: 'manual' });
  assert.deepEqual([own.steps, machine.plugins], [['pull', 'build', 'restart'], [undefined]]);
  const lines = await log();
  assert.deepEqual(lines.map(line => [line.tool, line.ok, line.skipped]),
    [['claude', false, 'a session is working'], ['antigravity', true, undefined], ['dev-mods', true, undefined]]);
  assert.deepEqual([lines[2].before, lines[2].after], ['aaaaaaa', 'bbbbbbb']);
  assert.equal(updates.state().own?.last?.after, 'bbbbbbb');
});

test('the daily run and the update of one CLI leave the checkout and the dashboard alone', async t => {
  const { updates, enable } = await fixture(t);
  await enable();
  const own = owned(updates);
  await updates.tick();
  await updates.run({ tools: ['claude'], trigger: 'manual' });
  assert.deepEqual(own.steps, []);
});

test('a pull or build that fails updates the rest, restarts nothing and reaches the Inbox', async t => {
  const { machine, updates, log, enable } = await fixture(t);
  await enable();
  const own = owned(updates);
  own.refuses = 'dev-mods is on topic, not main';
  machine.broken = { claude: 'offline', codex: 'no market' };
  await updates.run({ trigger: 'manual' });
  assert.deepEqual([own.steps, machine.versions.claude], [['pull'], '1.1.0']);
  assert.deepEqual((await log()).map(line => [line.tool, line.error]), [['claude', 'plugins: offline'], ['antigravity', undefined],
    ['dev-mods', 'git pull: dev-mods is on topic, not main; plugins of codex: no market']]);
  assert.ok(inboxItems({ repos: [], tools: updates.state() }).some(item => item.title.startsWith('dev-mods update failed: git pull')));
  Object.assign(own, { refuses: '', broken: 'npm run build failed', steps: [] });
  machine.broken = {};
  await updates.run({ trigger: 'manual' });
  assert.deepEqual(own.steps, ['pull', 'build']);
  assert.equal(updates.state().own?.last?.error, 'npm run build failed, so the dashboard was not restarted');
  own.broken = '';
  await updates.run({ trigger: 'manual' });
  assert.deepEqual([own.steps.at(-1), inboxItems({ repos: [], tools: updates.state() })], ['restart', []]);
});

test('a restart waits for what it would cut off, and nothing else starts meanwhile', async t => {
  const { updates, enable } = await fixture(t);
  await enable();
  const own = owned(updates);
  own.waits = 'Merge ready in atlas';
  const running = updates.run({ trigger: 'manual' });
  while (!updates.state().restart) await new Promise(done => setTimeout(done, 5));
  assert.equal(updates.state().restart?.waits, 'Merge ready in atlas');
  assert.deepEqual([updates.busy, (await updates.request()).status, own.steps], [false, 409, ['pull', 'build']]);
  own.waits = undefined;
  await running;
  assert.equal(own.steps.at(-1), 'restart');
});
