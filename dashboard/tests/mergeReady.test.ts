import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parsePrs } from '../../plugins/gh-status/hooks/gh.ts';
import { bringCurrent, Keeper } from '../server/keep.ts';
import { MergeReady, type MergeSource } from '../server/mergeReady.ts';
import { slug } from '../server/github.ts';
import type { ActivityLine } from '../types.ts';
import { identify, repository, run } from './repository.ts';

const repo = { folder: 'checkout', host: 'github.com', owner: 'o', name: 'r' };
const key = slug(repo);
type Check = 'pass' | 'fail' | 'pending' | 'none';

/** Two pull requests from another machine, #4 and #7, with passing checks. GitHub is a bare repository. */
async function setup(t: TestContext) {
  const { root, path, remote } = await repository(t);
  const other = join(root, 'other');
  run(root, 'clone', '-q', '-c', 'core.autocrlf=false', remote, other);
  await identify(other);
  const oid = (ref: string) => run(remote, 'rev-parse', ref).trim();
  const commit = async (branch: string, file: string, text = file) => {
    run(other, 'fetch', '-q', 'origin');
    run(other, 'checkout', '-q', '-B', branch, run(remote, 'branch', '--list', branch) ? `origin/${branch}` : 'origin/main');
    await writeFile(join(other, file), text);
    run(other, 'add', '.');
    run(other, 'commit', '-qm', `change ${file}`);
    run(other, 'push', '-q', 'origin', branch);
    return oid(branch);
  };
  const names: Record<number, string> = { 4: 'issue/1-four', 7: 'issue/2-seven' };
  for (const [number, name] of Object.entries(names)) await commit(name, `${number}.txt`);

  const checks = new Map<string, Check[]>([4, 7].map(number => [oid(names[number]), ['pass']]));
  const state = { merged: [] as string[], log: [] as string[], lines: [] as Omit<ActivityLine, 'v' | 'at'>[], now: 0, sleeps: 0, holds: [] as string[],
    author: 'me', fork: false, both: false, broken: false, via: [] as string[],
    labels: { 4: 'merge:manual', 7: 'merge:manual' } as Record<number, string>, runs: new Map<string, number>(), failed: 0, working: false,
    /** The pull requests whose agent resolves a conflict. */
    resolves: [] as number[],
    /** Runs at each wait. */
    waits: async (_step: string) => {}, limited: false };
  // A commit's next check state shows on each read; the last one stays.
  const check = (head: string) => {
    const left = checks.get(head) ?? ['none', 'pending', 'pass'];
    checks.set(head, left.length > 1 ? left.slice(1) : left);
    return left[0];
  };
  const open = (number: number) => run(remote, 'branch', '--list', names[number]).trim() !== '';
  const read = () => [4, 7].filter(open).map(number => ({
    ...parsePrs(JSON.stringify([{ number, headRefName: names[number], headRefOid: oid(names[number]), baseRefName: 'main',
      mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', labels: [{ name: state.labels[number] }], author: { login: state.author }, isCrossRepository: state.fork }]))[0],
    ...state.both && { labels: ['merge:auto', 'merge:manual'] },
    checks: check(oid(names[number])) }));
  let prs = read();
  const contains = (head: string) => run(remote, 'merge-base', head, 'main').trim() === oid('main');
  const source: MergeSource = {
    context: () => ({ repo, base: 'main', prs, checkouts: [{ folder: 'checkout', path, worktrees: [] }],
      scan: { main: oid('main'), conflicts: new Set() } }),
    sessions: async fresh => ({ fresh: true, stopped: [],
      places: fresh && state.working ? [{ busy: true, working: true, cwds: [], repo: 'checkout', issue: 1 }] : [] }),
    serial: (_key, work) => work(), refreshed: async () => { prs = read(); return true; },
    log: async (_repo, line) => { state.lines.push(line); },
    held: async (_repo, line) => { state.holds.push(line.error!); },
    resolves: (_repo, number) => state.resolves.includes(number),
    replaced: (_repo, number, before) => state.lines.some(line => line.kind === 'update' && line.pr === number && line.head === before),
    closed: () => false, made: (_repo, number, made) => state.lines.some(line => line.pr === number && line.commit === made),
    sleep: async ms => { state.now += ms; state.sleeps++; await state.waits(runner.state(key)?.step ?? ''); },
    merge: async (_repo, number, head, hold, via = 'merge-ready') => {
      const held = await hold?.();
      if (state.broken && !held) throw Error('GitHub is paused');
      if (held) return { merged: false, message: held, held };
      const name = names[number];
      assert.equal(oid(name), head);
      state.log.push(`merge ${number} ${contains(head) ? 'current' : 'behind'} ${checks.get(head)}`);
      state.via.push(via);
      run(other, 'fetch', '-q', 'origin');
      run(other, 'checkout', '-q', '-B', 'main', 'origin/main');
      run(other, 'merge', '-q', '--no-ff', '-m', `merge ${name}`, `origin/${name}`);
      run(other, 'push', '-q', 'origin', 'main', `:${name}`);
      state.lines.push({ kind: 'merge', via: 'merge-ready', branch: name, pr: number, head });
      return { merged: true, message: '' };
    },
    github: {
      viewer: async () => 'me', assertAvailable: () => {}, fraction: () => 1,
      pausedUntil: () => state.limited ? state.now + 1 : undefined,
      headRuns: async (_repo, head) => ({ total: 1, unfinished: state.runs.get(head) ?? 0, failed: state.failed }),
      pull: async (_repo, number) => ({ open: open(number), head: oid(names[number]), base: 'main', fork: false, commit: undefined }),
      updateBranch: async (_repo, number) => {
        state.log.push(`update ${number}`);
        run(other, 'fetch', '-q', 'origin');
        run(other, 'checkout', '-q', '-B', 'update', `origin/${names[number]}`);
        run(other, 'merge', '-q', '--no-edit', 'origin/main');
        run(other, 'push', '-q', 'origin', `update:${names[number]}`);
      },
    },
  };
  const runner = new MergeReady(source, () => state.now);
  return { state, source, runner, commit, names, checks, oid, contains,
    press: () => runner.start(repo, prs.map(({ number, head, checks, branch }) => ({ number, head, checks, branch })).reverse()),
    finished: async () => { while (runner.state(key)) await new Promise(done => { setImmediate(done); }); } };
}

test('merges one at a time after checks pass', async t => {
  const { state, runner, source, press, finished } = await setup(t);
  const keeper = new Keeper(source, (at, number) => runner.queued(at, number));
  assert.equal(press().message, 'Merge ready started: #4, #7');
  assert.throws(press, /already running/);
  assert.deepEqual(runner.state(key)?.queue, [4, 7]);
  const queues: number[][] = [];
  state.waits = async () => {
    queues.push(runner.state(key)!.queue);
    // The automatic updates leave a queued pull request to the run.
    await keeper.scanned(key);
  };
  await finished();
  // #7 waits out "no checks yet" and "pending" on its new commit.
  assert.deepEqual(state.log, ['merge 4 current pass', 'update 7', 'merge 7 current pass']);
  assert.deepEqual(queues.at(-1), [7]);
  assert.deepEqual(state.lines.map(line => [line.kind, line.pr]), [['merge', 4], ['update', 7], ['merge', 7]]);
  assert.equal(runner.state(key), undefined);
});

test('passing checks are not enough while a workflow run is unfinished', async t => {
  const { state, names, oid, press, finished } = await setup(t);
  const head = oid(names[4]);
  state.runs.set(head, 1);
  state.waits = async () => {
    assert.ok(state.sleeps > 1 || !state.log.length);
    state.runs.set(head, 0);
  };
  press();
  await finished();
  assert.equal(state.log.length, 3);
});

test('goes on past a conflict that its agent resolves', async t => {
  const { commit, press, finished, state } = await setup(t);
  // The new head needs the owner's Merge again.
  state.resolves = [4];
  await commit('main', '4.txt', 'main');
  press();
  await finished();
  assert.deepEqual(state.log, ['update 7', 'merge 7 current pass']);
  assert.deepEqual(state.lines.filter(line => line.kind === 'stopped'), []);
});

test('stops and tells the Inbox', async t => {
  const failing = await setup(t);
  failing.checks.set(failing.oid(failing.names[4]), ['fail']);
  failing.press();
  await failing.finished();
  assert.deepEqual(failing.state.log, []);
  assert.deepEqual(failing.state.lines, [{ kind: 'stopped', via: 'merge-ready', branch: 'issue/1-four', pr: 4,
    head: failing.oid('issue/1-four'), error: 'checks failing' }]);

  const conflict = await setup(t);
  await conflict.commit('main', '7.txt', 'main');
  conflict.press();
  await conflict.finished();
  assert.deepEqual(conflict.state.log, ['update 4', 'merge 4 current pass']);
  assert.equal(conflict.state.lines.at(-1)!.error, 'conflicts with main in 7.txt');

  const foreign = await setup(t);
  await foreign.commit('main', 'new.txt');
  foreign.state.waits = async () => { foreign.state.waits = async () => {}; await foreign.commit(foreign.names[4], 'theirs.txt'); };
  foreign.press();
  await foreign.finished();
  assert.deepEqual(foreign.state.log, ['update 4']);
  assert.equal(foreign.state.lines.at(-1)!.error, 'it changed after Merge ready was pressed');
});

test('a pull request that never gets ready ends the run, a GitHub limit does not count', async () => {
  // No repository: an hour is 120 polls, too many to start Git for each.
  const hour = 60 * 60_000;
  const [parsed] = parsePrs(JSON.stringify([{ number: 4, headRefName: 'issue/1-four', headRefOid: 'head', baseRefName: 'main',
    mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', labels: [{ name: 'merge:manual' }] }]));
  const pr = { ...parsed, checks: 'pending' as const };
  const lines: Omit<ActivityLine, 'v' | 'at'>[] = [];
  let now = 0;
  const source = {
    context: () => ({ repo, base: 'main', prs: [pr], checkouts: [] }),
    serial: (_key: string, work: () => unknown) => work(), refreshed: async () => true,
    log: async (_repo: unknown, line: Omit<ActivityLine, 'v' | 'at'>) => { lines.push(line); },
    closed: () => false, replaced: () => false,
    // Stops a run that misses its limit, so that the test fails instead of hanging.
    sleep: async (ms: number) => { now += ms; if (now > 5 * hour) runner.stop(repo); },
    github: { fraction: () => 1, pausedUntil: () => now < 3 * hour ? now + 1 : undefined },
  } as unknown as MergeSource;
  const runner = new MergeReady(source, () => now, async () => ({ state: 'current', head: pr.head! }));
  runner.start(repo, [pr]);
  while (runner.state(key)) await new Promise(done => { setImmediate(done); });
  assert.equal(lines.at(-1)?.error, 'not ready after 60 minutes: waiting for its checks');
  assert.equal(now, 4 * hour);
});

test('leaves merge:auto alone and can be stopped', async t => {
  const { state, runner, press, finished } = await setup(t);
  // Handed over to the merge workflow after the press.
  state.labels[4] = 'merge:auto';
  state.waits = async () => { runner.stop(repo); assert.equal(runner.state(key)?.stopping, true); };
  press();
  await finished();
  assert.deepEqual(state.log, ['merge 7 current pass']);
  assert.throws(() => runner.stop(repo), /not running/);

  const stopped = await setup(t);
  stopped.state.waits = async () => { stopped.runner.stop(repo); };
  stopped.press();
  await stopped.finished();
  assert.deepEqual(stopped.state.log, ['merge 4 current pass', 'update 7']);
  assert.ok(!stopped.state.lines.some(line => line.kind === 'stopped'));
  stopped.press();
  await stopped.runner.close();
  assert.equal(stopped.state.log.length, 2);
});

test('a failed workflow run stops the run even when the checks still say pass', async t => {
  const { state, press, finished } = await setup(t);
  state.failed = 1;
  press();
  await finished();
  assert.deepEqual(state.log, []);
  assert.equal(state.lines.at(-1)!.error, 'checks failing');
});

test('an agent that woke since the last scan holds the merge', async t => {
  const { state, runner, press, finished } = await setup(t);
  state.working = true;
  const steps: string[] = [];
  state.waits = async step => { steps.push(step); assert.deepEqual(state.log, []); state.working = false; state.waits = async () => {}; };
  press();
  await finished();
  assert.deepEqual(steps, ['its agent is working']);
  assert.equal(state.log[0], 'merge 4 current pass');
  assert.equal(runner.state(key), undefined);
});

test('a run waits for GitHub when its pull request was updated before its turn', async t => {
  const { state, source, commit, checks, names, oid } = await setup(t);
  await commit('main', 'new.txt');
  // The old commit's checks don't count any more.
  checks.set(oid(names[4]), ['fail']);
  let first = true;
  const runner = new MergeReady({ ...source, serial: async (_key, work) => {
    if (first) { first = false; const context = source.context(key)!; await bringCurrent(source, context, context.prs[0]); }
    return work();
  } }, () => state.now);
  runner.start(repo, source.context(key)!.prs.slice(0, 1));
  while (runner.state(key)) await new Promise(done => { setImmediate(done); });
  assert.deepEqual([state.log, state.holds], [['update 4', 'merge 4 current pass'], []]);
  assert.deepEqual(state.lines.map(line => line.kind), ['update', 'merge']);
});

const behind = (number: number) => `#${number} does not contain the newest main`;

test('Merge merges a pull request that contains main', async t => {
  const { state, runner, names, oid } = await setup(t);
  state.working = true;
  assert.equal((await runner.press(repo, 4, oid(names[4]))).merged, true);
  assert.deepEqual([state.log, state.via], [['merge 4 current pass'], ['button']]);
});

test('Merge brings a merge:auto pull request up to date and leaves it to the workflow', async t => {
  const { state, source, runner, commit, names, oid, contains } = await setup(t);
  state.labels[4] = 'merge:auto';
  await source.refreshed(key);
  await commit('main', 'new.txt');
  const before = oid(names[4]);
  assert.deepEqual(await runner.press(repo, 4, before),
    { merged: false, updated: true, message: 'Updated #4 with main. The merge workflow merges it once CI has passed.' });
  assert.notEqual(oid(names[4]), before);
  assert.ok(contains(oid(names[4])));
  assert.deepEqual([state.log, runner.state(key)], [['update 4'], undefined]);
});

test('Merge refuses a commit that an update just replaced', async t => {
  const { state, source, runner, commit, names, oid } = await setup(t);
  await commit('main', 'new.txt');
  const before = oid(names[4]);
  const context = source.context(key)!;
  assert.equal((await bringCurrent(source, context, context.prs[0])).state, 'updated');
  await assert.rejects(runner.press(repo, 4, before), /changed since it was checked/);
  assert.deepEqual([state.log, state.holds], [['update 4'], []]);
});

test('Merge hands a merge:manual pull request to a run of its own', async t => {
  const { state, runner, commit, names, oid, finished } = await setup(t);
  await commit('main', 'new.txt');
  assert.match((await runner.press(repo, 4, oid(names[4]))).message, /Merge ready merges it once/);
  // While it runs, nothing else is updated that it could not merge afterwards.
  const before = oid(names[7]);
  assert.deepEqual(await runner.press(repo, 7, before), { merged: false, untested: true, message: `${behind(7)}, and Merge ready is running` });
  assert.equal(oid(names[7]), before);
  await finished();
  assert.deepEqual([state.log, state.via], [['update 4', 'merge 4 current pass'], ['merge-ready']]);
});

test('a held, failed or conflicting update merges nothing', async t => {
  const { state, source, runner, commit, names, oid } = await setup(t);
  await commit('main', 'new.txt');
  const head = oid(names[4]);
  state.working = true;
  assert.deepEqual(await runner.press(repo, 4, head),
    { merged: false, untested: true, message: 'The branch of #4 was not updated: its agent is working' });
  state.working = false;
  source.github.updateBranch = async () => { throw Error('GitHub refused'); };
  assert.deepEqual(await runner.press(repo, 4, head),
    { merged: false, untested: true, message: 'The branch of #4 was not updated: GitHub refused' });
  await commit('main', '4.txt', 'other');
  assert.deepEqual(await runner.press(repo, 4, head),
    { merged: false, message: 'The branch of #4 was not updated: it conflicts with main in 4.txt' });
  assert.deepEqual([state.log, state.holds, oid(names[4])], [[], ['its agent is working', 'the update failed: GitHub refused'], head]);
});

test('a confirmed merge takes the commit as it is', async t => {
  const { state, runner, commit, names, oid } = await setup(t);
  await commit('main', 'new.txt');
  assert.equal((await runner.press(repo, 4, oid(names[4]), true)).merged, true);
  assert.deepEqual([state.log, state.via], [['merge 4 behind pass'], ['button']]);
});

test("Merge never updates someone else's branch", async t => {
  const { state, source, runner, names, oid } = await setup(t);
  state.author = 'other';
  await source.refreshed(key);
  // One that contains main merges, whoever wrote it. It moves main, so #4 is behind from here on.
  assert.equal((await runner.press(repo, 7, oid(names[7]))).merged, true);
  const head = oid(names[4]);
  for (const [author, fork] of [['other', false], ['app/dependabot', false], ['me', true]] as const) {
    Object.assign(state, { author, fork });
    await source.refreshed(key);
    assert.deepEqual(await runner.press(repo, 4, head),
      { merged: false, untested: true, message: `${behind(4)}, and the dashboard updates only your own branches` });
  }
  assert.deepEqual([state.log, oid(names[4])], [['merge 7 current pass'], head]);
});

test("Merge refuses to guess when main can't be read", async t => {
  const { state, source, runner, names, oid } = await setup(t);
  source.github.assertAvailable = () => { throw Error('GitHub is paused'); };
  assert.deepEqual(await runner.press(repo, 4, oid(names[4])),
    { merged: false, untested: true, message: 'Could not check whether #4 contains the newest main: GitHub is paused' });
  assert.deepEqual(state.log, []);
});

test('an error of the merge itself offers no untested merge, a failing account gives its reason', async t => {
  const { state, source, runner, commit, names, oid } = await setup(t);
  state.broken = true;
  await assert.rejects(runner.press(repo, 4, oid(names[4])), /GitHub is paused/);
  state.broken = false;
  await commit('main', 'new.txt');
  source.github.viewer = async () => { throw Error('no answer'); };
  assert.deepEqual(await runner.press(repo, 4, oid(names[4])),
    { merged: false, untested: true, message: `${behind(4)}, and your GitHub account could not be read: no answer` });
});

test('Merge treats a pull request with both merge labels as manual', async t => {
  const { state, source, runner, commit, names, oid, finished } = await setup(t);
  state.both = true;
  await source.refreshed(key);
  await commit('main', 'new.txt');
  assert.match((await runner.press(repo, 4, oid(names[4]))).message, /Merge ready merges it once/);
  await finished();
});
