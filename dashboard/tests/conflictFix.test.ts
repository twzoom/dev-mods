import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { mergeStatus } from '../../plugins/gh-status/hooks/gh.ts';
import type { Pr } from '../../plugins/gh-status/types/index.d.ts';
import { ConflictLog } from '../server/ciLog.ts';
import { ConflictFixer, resolveContext } from '../server/conflictFix.ts';
import { defaults, type Settings } from '../server/settings.ts';
import type { StartRequest, StartResult } from '../server/starts.ts';
import type { BranchConflict, ConflictFix, RepoSnapshot, Session } from '../types.ts';

const NOW = Date.UTC(2030, 0, 1);
const MINUTE = 60_000;

/** Pull requests #11 and #12 for the issues 1 and 2, with the commits h11 and h12. */
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-conflict-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pr = (number: number, more: Partial<Pr> = {}) => {
    const row: Pr = { number, title: '', branch: `issue/${number - 10}-x`, head: `h${number}`, author: 'me', base: 'main', isDraft: false,
      url: '', review: '', checks: 'pass', fork: false, failures: [], conflicts: false, behind: false, mergeState: 'CLEAN', closes: [],
      labels: ['merge:auto'], updatedAt: '', ...more };
    return { ...row, merge: mergeStatus(row) };
  };
  const issue = (number: number) => ({ number, title: `Issue ${number}`, url: `https://github.com/o/r/issues/${number}`, labels: [],
    assignees: [], milestone: '', createdAt: '', status: '', inWork: true, notes: [] });
  const repo: RepoSnapshot = { folder: 'r', host: 'github.com', owner: 'o', name: 'r', defaultBranch: 'main', fetchedAt: NOW, stale: false,
    issues: [issue(1), issue(2)], prs: [pr(11), pr(12)], flights: { branches: [], shared: [], conflicts: [] } };
  const state = {
    now: NOW, sessions: [] as Session[], starts: [] as StartRequest[], working: false, fresh: true, wait: undefined as string | undefined,
    pull: {} as object, reply: { status: 200, body: { message: 'started' } as StartResult },
    settings: { ...defaults(directory), agents: { claude: { enabled: true } } } as Settings,
  };
  const fixer = () => {
    const log = new ConflictLog(directory);
    return new ConflictFixer({
      refresh: { conflictStarts: repo => log.read(repo), recordConflictStart: (repo, line) => log.add(repo, line) },
      agents: { start: async request => { state.starts.push(request); return state.reply; } },
      github: { pausedUntil: () => undefined, pull: async (_repo, number) => ({ open: true, base: 'main', fork: false, labels: [], commit: undefined,
        head: repo.prs!.find(item => item.number === number)!.head!, ...state.pull }) },
      sessions: async () => ({ stopped: [], fresh: state.fresh,
        places: state.working ? [{ cwds: [], repo: 'r', issue: 1, busy: true, working: true }] : [] }),
      settings: async () => state.settings, wait: () => state.wait, now: () => state.now,
    });
  };
  /** Scans until the background starts have settled, and says where each conflict stands. */
  const settle = async (fixer: ConflictFixer) => {
    for (let index = 0; index < 4; index++) {
      await fixer.scan([repo], state.sessions);
      await setTimeout(15);
    }
    return Object.fromEntries(fixer.state('r')!.map(fix => [fix.pr, fix])) as Record<number, ConflictFix>;
  };
  const between = (left: string, right: string, tips: string[], more: Partial<BranchConflict> = {}): BranchConflict =>
    ({ branches: [left, right], files: ['src/a.py'], since: 1, tips, published: true, ...more });
  const main = (number: number) => between('main', `issue/${number - 10}-x`, ['m', `h${number}`]);
  const pair = between('issue/1-x', 'issue/2-x', ['h11', 'h12']);
  const later = (minutes: number) => { repo.fetchedAt = state.now += minutes * MINUTE; };
  return { directory, repo, state, fixer, settle, pr, main, pair, later };
}

const session = (state: Session['state'], more: Partial<Session> = {}): Session =>
  ({ host: 'claude', id: state, state, group: 'working', last: state, at: NOW, repo: 'r', issue: 1, limited: false, ...more });

test('resumes the agent of a pull request that conflicts with main, once per commit', async t => {
  const { directory, repo, state, fixer, settle, main, later } = await fixture(t);
  state.settings.agents = { claude: { enabled: true }, codex: { enabled: true } };
  state.sessions = [session('finished', { host: 'codex' })];
  repo.flights!.conflicts = [main(11)];
  const first = fixer();
  assert.equal((await settle(first))[11].stage, 'starting');
  assert.equal(state.starts.length, 1);
  const [{ action, host, issue, context }] = state.starts;
  assert.deepEqual([action, host, issue.number], ['resume', 'codex', 1]);
  assert.equal(context, 'PR #11 conflicts with "main" in "src/a.py". Merge that branch in, resolve the conflict yourself '
    + 'so that both changes keep working, and update the PR.');
  const line = JSON.parse(await readFile(join(directory, 'conflicts', 'github.com', 'o', 'r.jsonl'), 'utf8'));
  assert.deepEqual(line, { v: 1, at: NOW, repo: 'github.com/o/r', pr: 11, head: 'h11', issue: 1, host: 'codex' });
  // Also after a restart. While the agent is on it the conflict stays quiet; without a new commit it is the owner's.
  later(10);
  state.sessions = [session('working')];
  assert.equal((await settle(fixer()))[11].stage, 'fixing');
  state.sessions = [session('finished', { at: state.now + 1 })];
  assert.equal((await settle(fixer()))[11].stage, 'fixing', 'its push may not be read yet');
  later(1);
  assert.equal((await settle(fixer()))[11].stage, 'used');
  assert.equal(state.starts.length, 1);
});

test('two branches that conflict only with each other need nothing', async t => {
  const { repo, state, fixer, settle, pair } = await fixture(t);
  repo.flights!.conflicts = [pair];
  assert.deepEqual(await settle(fixer()), {});
  assert.equal(state.starts.length, 0);
});

test('a conflict that is not published, or of an older commit, starts nothing', async t => {
  const { repo, state, fixer, settle, main } = await fixture(t);
  repo.flights!.conflicts = [{ ...main(11), published: false }, { ...main(12), tips: ['m', 'old'] }];
  assert.deepEqual(await settle(fixer()), {});
  assert.equal(state.starts.length, 0);
});

test('GitHub\'s word is enough without a trial merge', async t => {
  const { repo, state, fixer, settle, pr } = await fixture(t);
  repo.prs = [pr(11, { conflicts: true })];
  await settle(fixer());
  assert.match(state.starts[0].context!, /^PR #11 conflicts with "main"\. Merge/);
});

test('one that merges by itself goes first, and the other takes it in afterwards', async t => {
  const { repo, state, fixer, settle, pr, main, pair, later } = await fixture(t);
  repo.prs = [pr(11), pr(12, { checks: 'pending' })];
  repo.flights!.conflicts = [main(11), pair];
  const running = fixer();
  const { 11: waiting } = await settle(running);
  assert.deepEqual([waiting.stage, waiting.ahead, state.starts.length], ['queued', 12, 0]);
  // It landed.
  repo.prs = [pr(11)];
  repo.flights!.conflicts = [main(11)];
  later(5);
  await settle(running);
  assert.equal(state.starts.length, 1);
});

test('of two that both conflict with main and each other the older one is resolved first', async t => {
  const { repo, state, fixer, settle, pr, main, pair, later } = await fixture(t);
  repo.flights!.conflicts = [main(11), main(12), pair];
  const running = fixer();
  const both = await settle(running);
  assert.deepEqual([both[11].stage, both[12].stage, both[12].ahead], ['starting', 'queued', 11]);
  assert.deepEqual(state.starts.map(start => start.issue.number), [1]);
  // Resolved, but it waits for the owner's Merge: that holds nothing up.
  repo.prs = [pr(11, { head: 'n11', labels: ['merge:manual'] }), pr(12)];
  repo.flights!.conflicts = [main(12), { ...pair, tips: ['n11', 'h12'] }];
  later(5);
  await settle(running);
  assert.deepEqual(state.starts.map(start => start.issue.number), [1, 2]);
});

test('two that conflict with main only are both resolved', async t => {
  const { repo, state, fixer, settle, main } = await fixture(t);
  repo.flights!.conflicts = [main(11), main(12)];
  await settle(fixer());
  assert.deepEqual(state.starts.map(start => start.issue.number), [1, 2]);
});

test('nobody waits forever for one that never merges', async t => {
  const { repo, state, fixer, settle, main, pair, later } = await fixture(t);
  repo.flights!.conflicts = [main(11), pair];
  const running = fixer();
  assert.equal((await settle(running))[11].stage, 'queued');
  later(61);
  await settle(running);
  assert.equal(state.starts.length, 1);
});

test('waits for a working agent, the list of agents and the usage limit', async t => {
  const { repo, state, fixer, settle, main, later } = await fixture(t);
  repo.flights!.conflicts = [main(11)];
  const running = fixer();
  for (const busy of [session('working'), session('waiting'), session('finished', { phase: 'code-review' })]) {
    state.sessions = [busy];
    assert.equal((await settle(running))[11].stage, 'held');
  }
  state.sessions = [];
  state.wait = 'Waiting for limit reset';
  const held = (await settle(running))[11];
  assert.deepEqual([held.stage, held.reason], ['held', 'Waiting for limit reset']);
  state.wait = undefined;
  // Seen by the fresh look only.
  for (const look of [{ working: true, fresh: true }, { working: false, fresh: false }]) {
    Object.assign(state, look);
    later(1);
    assert.equal((await settle(running))[11].stage, 'checking');
  }
  assert.equal(state.starts.length, 0);
  state.fresh = true;
  later(1);
  await settle(running);
  assert.equal(state.starts.length, 1);
});

test('stops at the attempts cap', async t => {
  const { repo, state, fixer, settle, pr, later } = await fixture(t);
  state.settings.conflicts = { attempts: 2 };
  const running = fixer();
  let last: ConflictFix | undefined;
  for (const head of ['a', 'b', 'c']) {
    repo.prs = [pr(11, { head, conflicts: true })];
    later(10);
    last = (await settle(running))[11];
  }
  assert.deepEqual([last?.stage, last?.attempts, last?.limit, state.starts.length], ['out', 2, 2, 2]);
  assert.equal(running.takes('r', 11), false);
  // The owner pressed Fix conflict.
  state.sessions = [session('working')];
  assert.equal((await settle(running))[11].stage, 'fixing');
});

test('leaves to the owner what no agent may take', async t => {
  const { repo, state, fixer, settle, pr, main } = await fixture(t);
  const stage = async () => { const running = fixer(); const fix = (await settle(running))[11]; return [fix.stage, running.takes('r', 11)]; };
  repo.flights!.conflicts = [main(11)];
  for (const conflicts of [{ autoFix: false }, { attempts: 0 }]) {
    state.settings.conflicts = conflicts;
    assert.deepEqual(await stage(), ['off', false]);
  }
  delete state.settings.conflicts;
  for (const more of [{ labels: ['CI:Manual'] }, { fork: true }, { branch: 'mine' }]) {
    repo.prs = [pr(11, more)];
    assert.deepEqual(await stage(), ['skipped', false]);
  }
  repo.prs = [pr(11)];
  state.settings.agents = {};
  assert.deepEqual(await stage(), ['failed', false]);
  state.settings.agents = { claude: { enabled: true } };
  // Changed since the snapshot.
  for (const pull of [{ open: false }, { head: 'newer' }, { base: 'other' }, { fork: true }, { labels: ['ci:manual'] }]) {
    state.pull = pull;
    assert.deepEqual(await stage(), ['checking', true]);
  }
  assert.equal(state.starts.length, 0);
});

test('a start that fails is not retried for that commit', async t => {
  const { repo, state, fixer, settle, main } = await fixture(t);
  repo.flights!.conflicts = [main(11)];
  state.reply = { status: 409, body: { message: '#1 did not start: Workspace not trusted.' } };
  const fix = (await settle(fixer()))[11];
  assert.deepEqual([fix.stage, fix.reason, state.starts.length], ['failed', state.reply.body.message, 1]);
});

test('the context stays one line of at most 300 characters', () => {
  const context = resolveContext(123456, 'b"\n'.repeat(80), ['a\nb\u2028c' + '"'.repeat(400)]);
  assert.match(context, /^[^\p{Cc}\u2028\u2029]{1,300}$/u);
  assert.match(context, /and update the PR\.$/);
});
