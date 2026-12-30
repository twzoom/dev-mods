import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupArgv, type Runner } from '../../plugins/gh-status/hooks/gh.ts';
import { cleanupPlan, cleanupRun, type CleanupContext } from '../server/cleanup.ts';
import { parseAgents, presence, type Agent, type HookSession, type Presence } from '../server/sessions.ts';
import type { Session } from '../types.ts';
import { repository } from './repository.ts';
import { waitingAgent } from './waiting.ts';

const git = (path: string, ...args: string[]) => execFileSync('git', args, { cwd: path, encoding: 'utf8', stdio: 'pipe' });
const head = (path: string, branch: string) => git(path, 'rev-parse', `refs/heads/${branch}`).trim();
const exists = (path: string, branch: string) => git(path, 'branch', '--list', branch).trim() !== '';

/** A branch one commit ahead of main, squash-merged: its commit never reaches main. */
function branch(path: string, name: string) {
  git(path, 'checkout', '-q', '-b', name);
  git(path, 'commit', '-q', '--allow-empty', '-m', name);
  git(path, 'checkout', '-q', 'main');
  return head(path, name);
}

/** gh answers with a merged pull request for each branch in `merged`; everything else is recorded. */
function context(path: string, merged: Record<string, string>, more: Partial<CleanupContext> = {},
  sessions: () => Presence = () => ({ places: [], stopped: [], fresh: true })) {
  const calls: string[][] = [];
  const numbers = Object.keys(merged);
  const run: Runner = async argv => {
    if (argv[0] !== 'gh') { calls.push(argv); return { exitCode: 0, stdout: 'done', stderr: '' }; }
    const name = argv[4], number = numbers.indexOf(name) + 1;
    return { exitCode: 0, stderr: '', stdout: JSON.stringify(number ? [{ number, state: 'MERGED', isCrossRepository: false,
      headRefName: name, headRefOid: merged[name], url: `https://github.com/o/r/pull/${number}` }] : []) };
  };
  const value: CleanupContext = { path, folder: 'checkout', owner: 'o', name: 'r', open: [], run,
    sessions: async () => sessions(), ...more };
  return { value, calls };
}

const removable = async (value: CleanupContext) =>
  (await cleanupPlan(value)).items.filter(item => item.action === 'remove').map(item => item.id);
const reasons = async (value: CleanupContext) =>
  Object.fromEntries((await cleanupPlan(value)).items.map(item => [item.branch ?? item.session!.short, item.reason ?? 'remove']));

test('removes squash-merged branch and keeps unmerged', async t => {
  const { path } = await repository(t);
  const merged = { squashed: branch(path, 'squashed'), ahead: branch(path, 'ahead') };
  git(path, 'checkout', '-q', 'ahead');
  git(path, 'commit', '-q', '--allow-empty', '-m', 'later');
  git(path, 'checkout', '-q', 'main');
  branch(path, 'never-merged');
  const { value } = context(path, merged);
  assert.deepEqual(await reasons(value), { squashed: 'remove', ahead: 'has commits that are not in PR #2' });
  assert.deepEqual(await cleanupRun(value, await removable(value)), { lines: ['squashed: removed'] });
  assert.equal(exists(path, 'squashed'), false);
  assert.equal(exists(path, 'ahead'), true);
  assert.equal(exists(path, 'never-merged'), true);
});

test('never touches busy or dirty worktrees', async t => {
  const { root, path } = await repository(t);
  const merged = { 'issue/3-dirty': branch(path, 'issue/3-dirty'), 'issue/4-busy': branch(path, 'issue/4-busy'),
    'topic': branch(path, 'topic'), 'clean': branch(path, 'clean'), 'here': branch(path, 'here') };
  const tree = (name: string) => join(root, name);
  git(path, 'worktree', 'add', '-q', tree('three'), 'issue/3-dirty');
  git(path, 'worktree', 'add', '-q', tree('topic-tree'), 'topic');
  git(path, 'worktree', 'add', '-q', tree('clean-tree'), 'clean');
  await writeFile(join(tree('three'), 'work.txt'), 'x\n');
  await mkdir(join(tree('topic-tree'), 'deep'));
  // The session names its folder through a link; git reports the resolved one. A junction needs no rights on Windows.
  await symlink(tree('topic-tree'), tree('link'), 'junction');
  git(path, 'checkout', '-q', 'here');
  let working = false;
  let fresh = false;
  const sessions = (): Presence => ({ stopped: [], fresh, places: [
    { cwds: [path], repo: 'checkout', issue: 4, busy: true },
    { cwds: [join(tree('link'), 'deep')], busy: true },
    { cwds: [tree('clean-tree')], busy: working },
  ] });
  const { value, calls } = context(path, merged, {}, sessions);
  assert.equal((await reasons(value)).clean, 'the agent sessions could not be read');
  fresh = true;
  const found = await reasons(value);
  assert.match(found['issue/3-dirty'], /^uncommitted changes in /);
  assert.equal(found['issue/4-busy'], 'an agent is running');
  assert.equal(found.topic, 'an agent is running');
  assert.equal(found.here, 'checked out in checkout');
  assert.equal(found.clean, 'remove');
  const ids = await removable(value);
  // An agent that starts after the list was shown keeps the branch.
  working = true;
  assert.match((await cleanupRun(value, ids)).lines.join(), /changed since the list/);
  assert.equal(exists(path, 'clean'), true);
  working = false;
  assert.match((await cleanupRun(value, ids)).lines[0], /^clean: removed with its worktree /);
  assert.equal(existsSync(tree('clean-tree')), false);
  assert.equal(exists(path, 'clean'), false);
  assert.equal(existsSync(tree('three')), true);
  assert.deepEqual(calls, []);
});

test('keeps the branch of an agent whose subagent still runs after its turn', async t => {
  const { path } = await repository(t);
  const merged = { 'issue/4-busy': branch(path, 'issue/4-busy') };
  const repo = { folder: 'checkout', host: 'github.com', owner: 'o', name: 'r' };
  const { value } = context(path, merged, {}, () => waitingAgent({ repo, path, issue: 4, now: Date.now() }, 'busy').presence);
  assert.deepEqual(await reasons(value), { 'issue/4-busy': 'an agent is running' });
});

test('runs only confirmed items', async t => {
  const { path } = await repository(t);
  const merged = { one: branch(path, 'one'), two: branch(path, 'two') };
  const { value } = context(path, merged);
  const one = (await cleanupPlan(value)).items.find(item => item.branch === 'one')!.id;
  assert.deepEqual((await cleanupRun(value, [one, 'stale'])).lines,
    ['one: removed', '1 changed since the list and were kept']);
  assert.equal(exists(path, 'one'), false);
  assert.equal(exists(path, 'two'), true);
});

test('issue branches use py-flow cleanup', async t => {
  const { path } = await repository(t);
  const sha = branch(path, 'issue/6-done');
  let busy = false;
  const { value, calls } = context(path, { 'issue/6-done': sha }, {},
    () => ({ stopped: [], fresh: true, places: [{ cwds: [path], repo: 'checkout', issue: 6, busy }] }));
  const ids = await removable(value);
  // An agent that starts after the list was shown keeps py-flow's cleanup from running.
  busy = true;
  await cleanupRun(value, ids);
  assert.deepEqual(calls, []);
  busy = false;
  const lines = (await cleanupRun(value, await removable(value))).lines;
  assert.deepEqual(calls, [cleanupArgv(6, 'https://github.com/o/r/pull/1', sha)]);
  assert.deepEqual(lines, ['PR #1: done']);
});

test('removes only stopped main-checkout sessions', async t => {
  const { path } = await repository(t);
  const worktree = join(path, '.claude', 'worktrees', '5');
  const agent = (short: string | undefined, status: string, cwd = path): Agent =>
    ({ id: short ?? 'interactive', short, status, cwd, startedAt: 0 });
  const agents = [agent('aaaaaaa1', 'done'), agent('aaaaaaa2', 'busy'), agent('aaaaaaa3', 'done', worktree),
    agent('aaaaaaa4', 'done', join(worktree, 'deep')), agent(undefined, 'done'), agent('aaaaaaa5', 'busy'),
    agent('aaaaaaa6', 'done'), agent('aaaaaaa7', 'blocked'), { ...agent('aaaaaaa8', 'done'), defaulted: true }];
  assert.equal(parseAgents('[{"sessionId":"x"}]')[0].defaulted, true);
  const hook = (host: 'claude' | 'codex', id: string, event: HookSession['event'], more = {}): HookSession =>
    ({ host, id, event, at: 0, cwd: path, ...more });
  const hooks = [hook('claude', 'aaaaaaa1', 'ended'), hook('claude', 'aaaaaaa5', 'ended'),
    hook('claude', 'aaaaaaa6', 'ended', { terminal: true }), hook('codex', 'codex-1', 'ended')];
  const rows = hooks.map(item => ({ host: item.host, id: item.id, state: item.event, group: 'completed' }) as Session);
  const found = presence(rows, hooks, agents, [], true);
  // A hook that says ended does not make a busy row removable, and a terminal holds its session.
  assert.deepEqual(found.places.map(place => place.busy), [false, true, true, false]);
  assert.deepEqual(presence(rows, hooks, agents, [], false).stopped, []);
  // The row has the ID of the hook lines, also when Claude lists the session under another one.
  const alone = presence([], [hook('claude', 'row-9', 'ended')], [agent('aaaaaaa9', 'done')], [], true);
  assert.deepEqual(alone.stopped.map(({ id, short }) => [id, short]), [['row-9', 'aaaaaaa9']]);
  const { value, calls } = context(path, {}, {}, () => found);
  assert.deepEqual((await cleanupPlan(value)).items.map(item => item.session!.short), ['aaaaaaa1']);
  await cleanupRun(value, await removable(value));
  assert.deepEqual(calls, [['claude', 'rm', 'aaaaaaa1']]);

  // The page hears of each session that is gone, by the ID of its row.
  const told: string[] = [];
  const stopped = [{ id: 'row-1', short: 'aaaaaaa1', cwd: path }];
  let exitCode = 1;
  const next = context(path, {}, { removed: async id => { told.push(id); throw Error('disk full'); },
    run: async () => ({ exitCode, stdout: 'said', stderr: '' }) }, () => ({ places: [], stopped, fresh: true })).value;
  await cleanupRun(next, await removable(next));
  assert.deepEqual(told, []);
  exitCode = 0;
  const error = t.mock.method(console, 'error', () => {});
  assert.deepEqual((await cleanupRun(next, await removable(next))).lines, ['Session aaaaaaa1: said']);
  assert.deepEqual([told, error.mock.callCount()], [['row-1'], 1]);
});
