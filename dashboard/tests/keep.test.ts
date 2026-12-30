import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { parsePrs } from '../../plugins/gh-status/hooks/gh.ts';
import { bringCurrent, Keeper, type KeepContext, type Source } from '../server/keep.ts';
import type { ActivityLine } from '../types.ts';
import { identify, repository, run } from './repository.ts';
import { waitingAgent } from './waiting.ts';

const repo = { folder: 'checkout', host: 'github.com', owner: 'o', name: 'r' };
const oid = (path: string, ref: string) => run(path, 'rev-parse', ref).trim();
const parents = (path: string, commit: string) => run(path, 'show', '-s', '--format=%P', commit).trim().split(' ');
type Working = { cwds: string[]; repo?: string; issue?: number; worktree?: string; working?: boolean };

/** `issue/1-map` with a pushed commit, its pull request and, unless told otherwise, its worktree. Main has moved on. */
async function setup(t: TestContext, { worktree = true, name = 'issue/1-map' } = {}) {
  const { root, path, remote } = await repository(t);
  const tree = join(path, '.claude', 'worktrees', '1');
  await writeFile(join(path, '.git', 'info', 'exclude'), '.claude/\n');
  run(path, 'branch', name);
  run(path, 'worktree', 'add', '-q', tree, name);
  await writeFile(join(tree, 'a.txt'), 'branch\n');
  run(tree, 'commit', '-qam', 'work');
  run(tree, 'push', '-q', 'origin', name);
  const other = join(root, 'other');
  run(root, 'clone', '-q', '-c', 'core.autocrlf=false', remote, other);
  await identify(other);
  /** Commits on a branch of origin from another machine. */
  const commit = async (branch: string, file: string, text = file) => {
    run(other, 'fetch', '-q', 'origin');
    run(other, 'checkout', '-q', '-B', branch, `origin/${branch}`);
    await writeFile(join(other, file), text + '\n');
    run(other, 'add', '.');
    run(other, 'commit', '-qm', `change ${file}`);
    run(other, 'push', '-q', 'origin', branch);
    return oid(remote, branch);
  };
  if (!worktree) { run(path, 'worktree', 'remove', tree); run(path, 'branch', '-qD', name); }
  await commit('main', 'new.txt');

  const state = {
    now: 1_000_000, author: 'me', more: {} as object, working: [] as Working[], fresh: true, puts: [] as string[], conflicts: new Set<string>(),
    lines: [] as Omit<ActivityLine, 'v'>[], refreshed: 0, closed: false, stuck: false, held: [] as string[],
    /** Runs at the forced read of the agents, right before anything moves. */
    late: async () => {},
  };
  const pull = () => parsePrs(JSON.stringify([{ number: 5, author: { login: state.author }, headRefName: name,
    headRefOid: oid(remote, name), baseRefName: 'main', ...state.more }]))[0];
  let shown = pull();
  const source: Source = {
    context: (): KeepContext => {
      run(path, 'fetch', '-q', 'origin');
      return { repo, base: 'main', prs: [shown], scan: { main: oid(remote, 'main'), conflicts: state.conflicts },
        checkouts: [{ folder: 'checkout', path, worktrees: worktree ? [{ branch: `refs/heads/${name}`, revision: oid(tree, 'HEAD') }] : [] }] };
    },
    sessions: async fresh => {
      if (fresh) await state.late();
      return { fresh: state.fresh, stopped: [], places: state.working.map(place => ({ busy: true, working: true, ...place })) };
    },
    serial: (_key, work) => work(), refreshed: async () => { state.refreshed++; return true; },
    log: async (_repo, line) => { state.lines.push({ at: state.now, ...line }); },
    replaced: (_repo, number, before) => state.lines.some(line => line.pr === number && line.head === before && line.at > state.now - 10 * 60_000),
    held: async (_repo, line) => { state.held.push(line.error!); },
    closed: () => state.closed, sleep: async () => {},
    github: {
      viewer: async () => 'me', assertAvailable: () => {}, pausedUntil: () => undefined,
      pull: async () => ({ open: true, head: oid(remote, name), base: 'main', fork: false, commit: undefined }),
      updateBranch: async (_repo, number, head) => {
        state.puts.push(`${number} ${head}`);
        if (state.stuck) return;
        run(other, 'fetch', '-q', 'origin');
        run(other, 'checkout', '-q', '-B', name, `origin/${name}`);
        run(other, 'merge', '-q', '--no-edit', 'origin/main');
        run(other, 'push', '-q', 'origin', name);
      },
    },
  };
  const keeper = new Keeper(source, undefined, () => state.now);
  return { root, path, remote, tree, name, other, commit, state, source, keeper,
    /** GitHub was read and the branches were checked. */
    pass: async () => { shown = pull(); await keeper.scanned('key'); return keeper.state('key'); },
    head: () => oid(remote, name), here: () => oid(tree, 'HEAD') };
}

test('updates a clean idle branch and its worktree together', async t => {
  const { state, pass, head, here, remote, tree } = await setup(t);
  const before = head();
  assert.deepEqual(await pass(), { updating: undefined, held: [] });
  assert.deepEqual(parents(remote, head()), [before, oid(remote, 'main')]);
  assert.equal(here(), head());
  assert.equal(run(tree, 'status', '--porcelain'), '');
  assert.equal(run(tree, 'symbolic-ref', '--short', 'HEAD').trim(), 'issue/1-map');
  assert.equal((await readFile(join(tree, 'new.txt'), 'utf8')).trim(), 'new.txt');
  assert.deepEqual(state.lines, [{ at: state.now, kind: 'update', via: 'worktree', branch: 'issue/1-map', pr: 5, head: before, commit: head() }]);
  assert.equal(state.refreshed, 1);
  const updated = head();
  await pass();
  assert.deepEqual([head(), state.lines.length, state.refreshed], [updated, 1, 1]);
});

test('an update is not held for the commit it just replaced', async t => {
  for (const worktree of [true, false]) {
    const { state, keeper, pass, head } = await setup(t, { worktree });
    await pass();
    const updated = head();
    // Another branch check, before GitHub was read again.
    await keeper.scanned('key');
    assert.deepEqual([keeper.state('key').held, state.held, state.lines.length, state.puts.length, head()],
      [[], [], 1, worktree ? 0 : 1, updated]);
    // GitHub still names that commit much later: someone may have put it back.
    state.now += 10 * 60_000;
    await keeper.scanned('key');
    assert.equal(keeper.state('key').held.length, 1);
  }
});

test('skips a dirty worktree and says so', async t => {
  const { state, pass, head, here, tree } = await setup(t);
  const before = head();
  const held = [{ branch: 'issue/1-map', pr: 5, reason: 'uncommitted changes in .claude/worktrees/1' }];
  await writeFile(join(tree, 'draft.txt'), 'x');
  assert.deepEqual((await pass()).held, held);
  run(tree, 'clean', '-qfd');
  await writeFile(join(tree, 'a.txt'), 'edited');
  assert.deepEqual((await pass()).held, held);
  assert.deepEqual([head(), here(), state.lines.length], [before, before, 0]);
  assert.equal(await readFile(join(tree, 'a.txt'), 'utf8'), 'edited');
});

test('an agent waking mid-update stops the push and retries when idle', async t => {
  const { state, keeper, pass, head, here, tree } = await setup(t);
  const before = head();
  for (const agent of [{ cwds: [join(tree, 'deep')] }, { cwds: [], repo: 'checkout', issue: 1 }, { cwds: [], repo: 'checkout' }]) {
    state.late = async () => { state.working = [agent]; };
    assert.deepEqual((await pass()).held, [{ branch: 'issue/1-map', pr: 5, reason: 'its agent is working' }]);
    assert.deepEqual([head(), here(), run(tree, 'status', '--porcelain')], [before, before, '']);
    state.working = [];
  }
  state.late = async () => { run(tree, 'commit', '-q', '--allow-empty', '-m', 'the agent commits'); };
  assert.equal((await pass()).held[0].reason, 'it was just pushed to');
  assert.equal(head(), before);
  run(tree, 'reset', '-q', '--hard', before);
  state.late = async () => {};
  state.fresh = false;
  assert.equal((await pass()).held[0].reason, 'the agent sessions could not be read');
  state.fresh = true;
  state.working = [{ cwds: [tree] }];
  await pass();
  await keeper.look('key');
  assert.equal(head(), before);
  // Agents elsewhere don't count, and going idle is noticed without waiting for a new scan.
  state.working = [{ cwds: [], repo: 'checkout', issue: 12 }, { cwds: [], repo: 'other' }];
  await keeper.look('key');
  for (let tries = 0; (head() === before || here() !== head()) && tries < 300; tries++) await setTimeout(50);
  assert.notEqual(head(), before);
  assert.equal(here(), head());
});

test('an agent whose subagent still runs after its turn holds the update', async t => {
  const { state, path, pass, head } = await setup(t);
  const before = head();
  const places = (status: 'busy' | 'idle') => waitingAgent({ repo, path, issue: 1, now: state.now }, status).presence.places;
  state.working = places('busy');
  assert.deepEqual((await pass()).held, [{ branch: 'issue/1-map', pr: 5, reason: 'its agent is working' }]);
  assert.equal(head(), before);
  state.working = places('idle');
  await pass();
  assert.notEqual(head(), before);
});

test('never updates a conflicting branch', async t => {
  const { state, commit, pass, head, here } = await setup(t);
  const before = head();
  // Main conflicts since the scan, which still calls the branch clean.
  await commit('main', 'a.txt', 'main');
  assert.deepEqual((await pass()).held, []);
  state.conflicts.add('issue/1-map');
  await pass();
  assert.deepEqual([head(), here(), state.lines.length], [before, before, 0]);
});

test('uses update-branch without a worktree', async t => {
  const { state, pass, head, path, name } = await setup(t, { worktree: false });
  const before = head();
  await pass();
  assert.deepEqual(state.puts, [`5 ${before}`]);
  assert.notEqual(head(), before);
  assert.deepEqual(state.lines, [{ at: state.now, kind: 'update', via: 'github', branch: name, pr: 5, head: before, commit: head() }]);
  assert.equal(run(path, 'branch', '--list', name), '');
  await pass();
  assert.equal(state.puts.length, 1);
});

test('an update GitHub never makes is not logged and waits before it is asked for again', async t => {
  const { state, pass, head } = await setup(t, { worktree: false });
  const before = head();
  state.stuck = true;
  const held = [{ branch: 'issue/1-map', pr: 5, reason: 'the update failed: GitHub has not updated the branch yet' }];
  for (let passes = 0; passes < 3; passes++) assert.deepEqual((await pass()).held, held);
  assert.deepEqual([state.puts.length, state.lines.length, state.refreshed], [1, 0, 0]);
  state.now += 10 * 60_000;
  state.stuck = false;
  assert.deepEqual((await pass()).held, []);
  assert.notEqual(head(), before);
  assert.deepEqual([state.puts.length, state.lines.length], [2, 1]);
});

test('never recreates or overwrites a remote branch', async t => {
  const { state, commit, remote, pass, here, name, head } = await setup(t);
  const before = here();
  let theirs = '';
  state.late = async () => { theirs = await commit(name, 'theirs.txt'); };
  assert.match((await pass()).held[0].reason, /^the update failed: /);
  assert.deepEqual([head(), here(), state.lines.length], [theirs, before, 0]);
  run(remote, 'update-ref', `refs/heads/${name}`, before);
  state.now += 10 * 60_000;
  state.late = async () => { run(remote, 'update-ref', '-d', `refs/heads/${name}`); };
  assert.match((await pass()).held[0].reason, /^the update failed: /);
  assert.equal(run(remote, 'branch', '--list', name), '');
  assert.equal(here(), before);
});

test('a failed update waits before it is tried again', async t => {
  const { state, tree, pass, head, commit, path } = await setup(t);
  const before = head();
  let looks = 0;
  run(path, 'config', 'core.hooksPath', join(path, '.git', 'hooks'));
  state.late = async () => { looks++; };
  await writeFile(join(path, '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho not today >&2\nexit 1\n', { mode: 0o755 });
  assert.match((await pass()).held[0].reason, /^the update failed: not today/);
  await pass();
  assert.deepEqual([looks, head(), oid(tree, 'HEAD')], [1, before, before]);
  await commit('main', 'newer.txt');
  await pass();
  assert.equal(looks, 2);
  state.now += 10 * 60_000;
  await writeFile(join(path, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.deepEqual((await pass()).held, []);
  assert.notEqual(head(), before);
});

test('leaves other branches alone', async t => {
  const { state, tree, pass, head } = await setup(t);
  const before = head();
  for (const more of [{ isCrossRepository: true }, { baseRefName: 'issue/2-base' }, { author: { login: 'dependabot' } }]) {
    state.more = more;
    assert.deepEqual((await pass()).held, []);
  }
  state.more = {};
  run(tree, 'commit', '-q', '--allow-empty', '-m', 'not pushed');
  assert.equal((await pass()).held[0].reason, 'has commits that are not pushed');
  run(tree, 'reset', '-q', '--hard', before);
  assert.equal(head(), before);
  assert.equal(state.lines.length, 0);
});

test('a branch in the middle of a rebase is held, not updated on GitHub', async t => {
  const { state, tree, pass, head, commit } = await setup(t);
  await commit('main', 'a.txt', 'main');
  const before = head();
  run(tree, 'fetch', '-q', 'origin');
  assert.throws(() => run(tree, 'rebase', 'origin/main'));
  assert.equal((await pass()).held[0].reason, 'a rebase or bisect is under way in .claude/worktrees/1');
  assert.deepEqual([head(), state.puts], [before, []]);
});

test('catches a worktree up with its remote branch', async t => {
  const { state, tree, pass, head, here, commit, name, remote } = await setup(t);
  await pass();
  const theirs = await commit(name, 'theirs.txt');
  state.working = [{ cwds: [tree] }];
  // It already contains main, so there is nothing to hold up.
  assert.deepEqual((await pass()).held, []);
  assert.notEqual(here(), theirs);
  state.working = [];
  await pass();
  assert.deepEqual([here(), head()], [theirs, theirs]);
  await commit(name, 'more.txt');
  await commit('main', 'newer.txt');
  const before = head();
  await pass();
  assert.deepEqual(parents(remote, head()), [before, oid(remote, 'main')]);
  assert.equal(here(), head());
});

test('closing stops before the push', async t => {
  const { state, keeper, pass, head } = await setup(t);
  const before = head();
  let closing: Promise<void> | undefined;
  state.late = async () => { closing = keeper.close(); };
  await pass();
  await closing;
  assert.equal(head(), before);
  await pass();
  assert.equal(head(), before);
});

/** Runs a script in the worktree while the update is being pushed. */
async function whilePushing(path: string, script: string) {
  run(path, 'config', 'core.hooksPath', join(path, '.git', 'hooks'));
  await writeFile(join(path, '.git', 'hooks', 'pre-push'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

test('an ignored file is never overwritten', async t => {
  const { state, path, tree, pass, head, here, commit } = await setup(t);
  const before = head();
  await writeFile(join(path, '.git', 'info', 'exclude'), '.claude/\n*.cfg\n');
  await writeFile(join(tree, 'local.cfg'), 'mine');
  // The other clone doesn't ignore it.
  await commit('main', 'local.cfg', 'theirs');
  assert.equal((await pass()).held[0].reason, 'local.cfg in .claude/worktrees/1 is not in Git and would be overwritten');
  assert.deepEqual([head(), here(), state.lines.length], [before, before, 0]);
  assert.equal(await readFile(join(tree, 'local.cfg'), 'utf8'), 'mine');

  // It appears after the last look.
  run(tree, 'clean', '-qfdx');
  await whilePushing(path, 'printf mine > local.cfg');
  await pass();
  assert.notEqual(head(), before);
  assert.equal(here(), before);
  assert.equal(await readFile(join(tree, 'local.cfg'), 'utf8'), 'mine');
  assert.match(state.lines[0].error!, /^\.claude\/worktrees\/1 was not moved: .*local\.cfg/s);
});

test('a worktree that switched to another branch during the push stays there', async t => {
  const { state, path, remote, tree, pass, head } = await setup(t);
  const before = head(), main = oid(remote, 'main');
  await whilePushing(path, `git checkout -q -b other ${main}`);
  await pass();
  assert.notEqual(head(), before);
  assert.deepEqual([oid(tree, 'other'), oid(tree, 'HEAD'), oid(path, 'issue/1-map')], [main, main, before]);
  assert.equal(state.lines[0].error, '.claude/worktrees/1 was not moved: it moved during the push');
});

test('an agent that wakes during the push keeps its worktree as it is', async t => {
  const { state, tree, pass, head, here } = await setup(t);
  const before = head();
  let looks = 0;
  state.late = async () => { if (++looks === 2) state.working = [{ cwds: [tree] }]; };
  await pass();
  assert.notEqual(head(), before);
  assert.equal(here(), before);
  assert.equal(state.lines[0].error, '.claude/worktrees/1 was not moved: its agent is working');
});

test("no caller can update someone else's branch", async t => {
  const { state, source, head } = await setup(t);
  const before = head();
  const context = source.context('key')!;
  context.prs[0].author = 'dependabot';
  assert.equal((await bringCurrent(source, context, context.prs[0])).state, 'gone');
  assert.deepEqual([head(), state.lines.length], [before, 0]);
});

test('a held update is reported with its reason', async t => {
  const { state, pass, tree } = await setup(t);
  await writeFile(join(tree, 'a.txt'), 'not committed\n');
  await pass();
  state.now += 10 * 60_000;
  await pass();
  assert.deepEqual(new Set(state.held), new Set(['uncommitted changes in .claude/worktrees/1']));
});

test('a worktree that can\'t catch up with a current pull request is no held update', async t => {
  const { state, pass, tree, commit, name, path } = await setup(t);
  await pass();
  run(path, 'fetch', '-q', 'origin');
  await commit(name, 'more.txt');
  await writeFile(join(tree, 'a.txt'), 'not committed\n');
  await pass();
  assert.deepEqual(state.held, []);
});
