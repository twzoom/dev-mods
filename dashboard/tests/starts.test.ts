import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agents, type StartRequest } from '../server/starts.ts';
import type { Open } from '../server/terminal.ts';
import type { Target } from '../server/sessions.ts';

const repo = { folder: 'grove', host: 'github.com', owner: 'example', name: 'orchard' };
const issue = { number: 7, title: 'Prune', url: 'https://github.com/example/orchard/issues/7', labels: [] };
const key = 'e'.repeat(64);
const choices = [{ model: 'opus', effort: 'high', tier: 'strongest' }, { model: 'sonnet', effort: 'medium', tier: 'balanced' }];
const thread = { cwd: '/grove', model: 'm', effort: 'high', prompt: 'Work', name: 'orchard-7' };

// On Windows the runner looks uv up on PATH before it calls the fake `invoke`, and CI's dashboard job has no uv.
const bin = await mkdtemp(join(tmpdir(), 'starts-bin-'));
after(() => rm(bin, { recursive: true, force: true }));
await writeFile(join(bin, 'uv.exe'), '');
process.env.PATH = bin;

async function setup(t: import('node:test').TestContext, { preview = {}, receipt = {}, fail = '', killed = false, target, platform = 'win32', available }: {
  preview?: object; receipt?: object; fail?: string; killed?: boolean; target?: Target; platform?: string; available?: (host: string) => void;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'starts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const local = join(root, 'grove', '.claude');
  await mkdir(home); await mkdir(local, { recursive: true });
  const calls: string[][] = [];
  const opened: Open[] = [];
  const log: string[] = [];
  const clock = { now: 100_000 };
  const agents = new Agents({
    root, home, now: () => clock.now, terminal: () => 'C:\\wt.exe', available,
    system: { platform, env: { PATH: platform === 'win32' ? 'C:\\bin' : '/bin' }, exists: () => true, realpath: path => path },
    threads: { start: async item => { log.push(`start ${item.name}`); return 'id'; },
      stop: async id => {
        if (fail === 'stop') throw new Error('Codex did not stop');
        log.push(`stop ${id}`);
      },
      handOver: async ({ id }) => { log.push(`hand over ${id}`); },
      dismiss: async ({ id }) => { log.push(`dismiss ${id}`); } },
    session: () => target, changed: async () => { log.push('changed'); },
    open: async command => {
      if (fail === 'open') throw new Error('Could not open a window');
      log.push('open'); opened.push(command);
    },
    invoke: async (_file, args) => {
      const at = args.indexOf('coding');
      calls.push(at < 0 ? args : args.slice(at));
      const launching = args.includes('--launch');
      if (fail && launching) throw Object.assign(new Error('failed'), { stderr: `warning: x\n${fail}\n`, killed });
      const host = args[args.indexOf('--host') + 1];
      return { stdout: at < 0 ? '' : JSON.stringify(launching
        ? { pending: true, ...host === 'claude' ? { session: '6c509b42' } : { thread }, ...receipt }
        : { repo: 'example/orchard', number: 7, host, key, ready: true, status: 'ready', choices, ...preview }) };
    },
  });
  const start = (more: Partial<StartRequest> = {}) => agents.start({ repo, issue, action: 'work', host: 'claude', ...more });
  const save = (path: string, value: object) => writeFile(join(path, path === home ? 'settings.json' : 'settings.local.json'), JSON.stringify(value));
  const context = () => calls.at(-1)!.find(word => word.startsWith('--context='))!.slice(10);
  return { agents, start, calls, opened, log, clock, root, home, local, save, context };
}

test('a paused GitHub host blocks launcher preview and confirmation', async t => {
  let checks = 0;
  const { start, calls } = await setup(t, { available: host => {
    assert.equal(host, 'github.com');
    if (++checks !== 2) throw Error('GitHub limit reached');
  } });
  assert.equal((await start()).status, 409);
  assert.equal(calls.length, 0);
  assert.equal((await start()).status, 409);
  assert.equal(calls.length, 1);
});

test('one click previews and launches the recommendation in the background', async t => {
  const { start, calls, log } = await setup(t);
  assert.deepEqual(await start({ action: 'resume', context: 'Read the review' }),
    { status: 200, body: { message: 'Claude started on #7 in the background' } });
  assert.deepEqual(calls, [
    ['coding', '7', '--host', 'claude', '--repo', 'example/orchard'],
    ['coding', '7', '--host', 'claude', '--repo', 'example/orchard', '--background', '--launch', 'resume', '--choice', '0',
      '--expect', key, `--context=Resume GitHub issue #7: ${issue.url} Context: Read the review`],
  ]);
  assert.deepEqual(log, ['changed']);
});

test('without a recommendation nothing starts until a model is picked', async t => {
  const { start, calls } = await setup(t, { preview: { ready: false, status: 'conflict' } });
  const asked = await start();
  assert.equal(asked.status, 409);
  assert.match(asked.body.message, /#7 has more than one model label/);
  assert.deepEqual(asked.body.choices, [{ model: 'opus', effort: 'high' }, { model: 'sonnet', effort: 'medium' }]);
  assert.equal(calls.length, 1);
  assert.equal((await start({ key: asked.body.key, choice: 1 })).status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][calls[1].indexOf('--choice') + 1], '1');
});

test('changed requirements start only the reassessment, for every action', async t => {
  const changed = { preview: { ready: false, status: 'changed' }, receipt: { assessment: true } };
  const { start } = await setup(t, changed);
  assert.match((await start()).body.message, /reassessing #7. Click Work again/);
  assert.match((await (await setup(t, changed)).start({ action: 'resume' })).body.message, /reassessing #7. Click Resume again/);
});

test('own prompts and py-flow off are passed on as in gh-status', async t => {
  const { start, home, local, save, calls, context, clock, agents } = await setup(t, { preview: { ready: false, status: 'missing' } });
  const anyModel = (host: 'claude' | 'codex') => agents.anyModel(repo, host);
  assert.equal(await anyModel('claude'), false);
  const options = (workPrompt: string) => ({ 'gh-status@claude-mods': { options: { workPrompt } } });
  await save(home, { pluginConfigs: options('User #{number}') });
  await start({ key, choice: 0 });
  assert.equal(context(), 'User #7');
  assert.ok(!calls.at(-1)!.includes('--workflow'));
  clock.now += 60_000;
  await save(local, { pluginConfigs: options('/do-issue {number}') });
  await start({ key, choice: 0 });
  assert.equal(context(), '/do-issue 7');
  assert.equal(calls.at(-1)![calls.at(-1)!.indexOf('--workflow') + 1], 'prompt');
  clock.now += 60_000;
  await save(local, { pluginConfigs: options('/do-issue {number}'), enabledPlugins: { 'py-flow@claude-mods': false } });
  assert.equal((await start()).status, 200);
  assert.equal(calls.at(-1)![calls.at(-1)!.indexOf('--workflow') + 1], 'off');
  assert.deepEqual([await anyModel('claude'), await anyModel('codex')], [true, false]);
  clock.now += 60_000;
  await save(local, { pluginConfigs: options(' ') });
  assert.match((await start({ context: 'x' })).body.message, /set workPrompt/);
});

test('Codex requests permission for verification in the original ticket-bound prompt for every action', async t => {
  for (const action of ['work', 'resume'] as const) {
    const { start, log, context, calls } = await setup(t);
    assert.equal((await start({ host: 'codex', action, context: 'Read the review' })).status, 200);
    assert.deepEqual(log, ['start orchard-7', 'changed']);
    assert.match(context(), /exact pr-flow verification command with sandbox_permissions=require_escalated/);
    assert.match(context(), /Context: Read the review$/);
    assert.ok(!calls.at(-1)!.includes('--workflow'));
  }
});

test('a status write failure is reported without failing the start', async t => {
  const { start } = await setup(t, { receipt: { message: 'Check the agent. Status was not set: permission denied' } });
  assert.deepEqual(await start(), { status: 200, body: { message: 'Claude started on #7 in the background. Status was not set: permission denied' } });
});

test('failures name their reason and can be tried again; a success can not', async t => {
  const failed = await setup(t, { fail: 'coding failed: Claude did not start in the background: Workspace not trusted.' });
  const reply = { status: 502, body: { message: '#7 did not start: Claude did not start in the background: Workspace not trusted.' } };
  assert.deepEqual(await failed.start(), reply);
  assert.deepEqual(await failed.start(), reply);
  const old = await setup(t, { fail: 'pr_flow.py: error: unrecognized arguments: --background' });
  assert.match((await old.start()).body.message, /Update py-flow from Tools/);
  const { start, clock } = await setup(t);
  assert.deepEqual((await Promise.all([start(), start()])).map(item => item.status), [200, 409]);
  assert.equal((await start()).status, 409);
  clock.now += 30_000;
  assert.equal((await start()).status, 200);
});

test('opens, stops and shows only what a session offers', async t => {
  const target: Target = { actions: ['terminal', 'stop'], short: '6c509b42', cwd: 'C:\\grove' };
  const claude = await setup(t, { target });
  assert.equal((await claude.agents.act('claude', 'one', 'transcript')).status, 404);
  assert.equal((await claude.agents.act('claude', 'one', 'terminal')).status, 200);
  assert.deepEqual(claude.opened[0].args.slice(-3), ['C:\\bin\\claude.exe', 'attach', '6c509b42']);
  // Claude tells nothing of an attach, so this run remembers its own.
  assert.deepEqual([claude.agents.inTerminal('claude', 'one'), claude.agents.inTerminal('claude', 'two'), claude.agents.inTerminal('codex', 'one')], [true, false, false]);
  const mac = await setup(t, { target: { ...target, cwd: '/grove' }, platform: 'darwin' });
  await mac.agents.act('claude', 'one', 'terminal');
  assert.match(mac.opened[0].args.at(-1)!, /^cd '\/grove' && exec '\/bin\/claude' 'attach' '6c509b42'$/);
  assert.equal((await (await setup(t)).agents.act('claude', 'one', 'stop')).status, 404);
});

test('Open terminal joins the same Codex daemon without stopping the turn and can reopen later', async t => {
  const target: Target = { actions: ['terminal', 'stop'], cwd: 'C:\\grove' };
  const { agents, log, opened, clock } = await setup(t, { target });
  assert.equal((await agents.act('codex', 'one', 'terminal')).status, 200);
  assert.deepEqual(log, ['open', 'hand over one']);
  assert.deepEqual(opened[0].args.slice(-4), ['resume', '--remote', 'unix://', 'one']);
  assert.match((await agents.act('codex', 'one', 'terminal')).body.message, /just opened/);
  assert.equal(opened.length, 1);
  clock.now += 6000;
  assert.equal((await agents.act('codex', 'one', 'terminal')).status, 200);
  assert.equal((await agents.act('codex', 'one', 'stop')).status, 200);
  assert.deepEqual(log, ['open', 'hand over one', 'open', 'hand over one', 'stop one']);
  const mac = await setup(t, { target: { ...target, cwd: '/grove' }, platform: 'darwin' });
  await mac.agents.act('codex', 'two', 'terminal');
  assert.match(mac.opened[0].args.at(-1)!, /'resume' '--remote' 'unix:\/\/' 'two'$/);
});

test('a failed window leaves the running turn and its approvals alone', async t => {
  const target: Target = { actions: ['terminal', 'stop'], cwd: 'C:\\grove' };
  const { agents, log } = await setup(t, { target, fail: 'open' });
  assert.equal((await agents.act('codex', 'one', 'terminal')).status, 502);
  assert.deepEqual(log, []);
  const stuck = await setup(t, { target, fail: 'stop' });
  assert.equal((await stuck.agents.act('codex', 'one', 'stop')).status, 502);
  assert.deepEqual(stuck.opened, []);
});

test('the transcript folder opens only while it exists', async t => {
  const target: Target = { actions: ['transcript'], transcript: join(tmpdir(), 'one.jsonl') };
  const { agents, opened } = await setup(t, { target });
  assert.equal((await agents.act('claude', 'one', 'transcript')).status, 200);
  assert.deepEqual(opened[0].args, [tmpdir()]);
  target.transcript = join(tmpdir(), 'no-such-folder', 'one.jsonl');
  assert.match((await agents.act('claude', 'one', 'transcript')).body.message, /gone/);
});

test('Dismiss records the end and opens or stops nothing', async t => {
  const { agents, log } = await setup(t, { target: { actions: ['dismiss'], cwd: 'C:\\grove' } });
  assert.deepEqual(await agents.act('codex', 'one', 'dismiss'), { status: 200, body: { message: 'Dismissed Codex' } });
  assert.deepEqual(log, ['dismiss one']);
});

test('Claude stops by its short ID, and a failure says why', async t => {
  const target: Target = { actions: ['stop'], short: '6c509b42' };
  const { agents, calls, log } = await setup(t, { target, platform: process.platform });
  const reply = await agents.act('claude', 'one', 'stop');
  // The runner looks for a real `claude.exe` on Windows, which a test machine may lack.
  if (process.platform === 'win32' && reply.status === 502) return;
  assert.deepEqual(reply, { status: 200, body: { message: 'Stopped Claude' } });
  assert.deepEqual(calls[0], ['stop', '6c509b42']);
  assert.deepEqual(log, ['changed']);
});

test('a launcher that takes too long may still start its agent', async t => {
  const { start } = await setup(t, { fail: 'x', killed: true });
  assert.match((await start()).body.message, /may still start. Look at the Agents screen/);
  assert.equal((await start()).status, 409);
});

test('a Codex start counts as an agent from the first moment', async t => {
  const { start, agents } = await setup(t);
  const starting = start({ host: 'codex' });
  assert.deepEqual(agents.pending(), ['orchard-7']);
  await starting;
  assert.deepEqual(agents.pending(), []);
  const claude = start({ issue: { ...issue, number: 8 } });
  assert.deepEqual(agents.pending(), []);
  await claude.catch(() => {});
});
