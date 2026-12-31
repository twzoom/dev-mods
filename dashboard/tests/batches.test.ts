import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { mergeStatus } from '../../plugins/gh-status/hooks/gh.ts';
import { Batches, type BatchSource } from '../server/batches.ts';
import { UsageReader, type UsageOptions } from '../server/usage.ts';
import { Refused } from '../server/git.ts';
import { inboxItems } from '../server/inbox.ts';
import type { LinkedIssue, Outcome } from '../server/github.ts';
import type { Batch, CiStage, ConflictStage, RepoSnapshot, Session, ToolLimits } from '../types.ts';

const repo = { folder: 'checkout', host: 'github.com', owner: 'o', name: 'r' };
const MINUTE = 60_000;

/** A repository with open issues 1 to `count`, each saying what it depends on. Launching an agent gives it a session. */
async function setup(t: TestContext, bodies: Record<number, string>) {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-batch-'));
  const file = join(directory, 'batches', 'github.com', 'o', 'r.json');
  const world = { now: 1_000_000_000, fetchedAt: 1_000_000_000, stale: false, read: true, paused: false, fresh: true, limit: undefined as number | undefined,
    claude: true, off: undefined as string | undefined, settings: true, open: new Set(Object.keys(bodies).map(Number)), inWork: new Set<number>(),
    prs: [] as NonNullable<RepoSnapshot['prs']>, sessions: [] as Session[], outcomes: new Map<number, Outcome>(),
    blocked: new Map<number, LinkedIssue[]>(), parts: new Map<number, LinkedIssue[]>(), asked: [] as number[], unsaid: false,
    launched: [] as string[], starting: new Set<string>(), replies: new Map<number, { status: number; message: string; maybe?: boolean }>(),
    /** Runs while an agent is being started. */
    during: async (_number: number) => {} };
  const session = (issue: number, more: Partial<Session> = {}): Session => ({ host: 'claude', id: `s${issue}`, state: 'working', group: 'working',
    last: 'working', at: world.now, repo: 'checkout', issue, limited: false, ...more });
  const pr = (number: number, issue: number, more: object = {}) => {
    const row = { number, title: '', branch: `issue/${issue}-x`, head: 'h', author: 'me', base: 'main', isDraft: false, url: '', review: '', checks: 'pass' as const,
      fork: false, failures: [], conflicts: false, behind: false, mergeState: 'CLEAN', closes: [], labels: ['merge:auto'],
      updatedAt: new Date(world.now).toISOString(), ...more };
    return { ...row, merge: mergeStatus(row) };
  };
  const snapshot = (folder = 'checkout'): RepoSnapshot => ({ ...repo, folder, defaultBranch: 'main', fetchedAt: world.fetchedAt, stale: world.stale,
    prs: world.prs, issues: [...world.open].map(number => ({ number, title: `Issue ${number}`, url: '', labels: [], assignees: [], milestone: '',
      createdAt: '', status: '', inWork: world.inWork.has(number), notes: [] })) });
  const source: BatchSource = {
    input: async () => world.fresh ? { tracked: ['src/a.py'], prs: new Set(world.prs.map(item => item.number)),
      issues: [...world.open].map(number => ({ number, title: `Issue ${number}`, text: `Issue ${number}\n${bodies[number]}` })),
      links: new Map([...world.open].map(number => [number, world.unsaid ? { blocked: undefined, parts: undefined }
        : { blocked: world.blocked.has(number), parts: world.parts.has(number) }])) } : undefined,
    github: { pausedUntil: () => world.paused ? world.now + 1 : undefined,
      linked: async (_repo, number, kind) => {
        const found = (kind === 'sub_issues' ? world.parts : world.blocked).get(number) ?? (world.unsaid ? [] : undefined)!;
        if (!found.length && !world.unsaid) throw Error('GitHub request failed');
        return found;
      },
      isOpen: async (_repo, name) => name === 'o/open',
      outcome: async (_repo, number) => {
        world.asked.push(number);
        const outcome = world.outcomes.get(number);
        if (!outcome) throw Error('GitHub request failed');
        return outcome;
      } },
    look: async () => ({ sessions: world.sessions, read: world.read }),
    start: async ({ issue: { number }, action, host }) => {
      world.launched.push(`${action} ${number} ${host}`);
      await world.during(number);
      const reply = world.replies.get(number);
      if (reply) return { status: reply.status, body: { message: reply.message, maybe: reply.maybe } };
      world.sessions.push(session(number));
      return { status: 200, body: { message: 'started' } };
    },
    startingOn: (folder, number) => world.starting.has(`${folder}#${number}`),
    unavailable: () => world.off, claudeOn: () => world.claude,
    settings: async () => { if (!world.settings) throw Error('Invalid settings.json key: batch'); return { batch: { atOnce: world.limit } }; },
    usage: { current: () => [], reading: () => false },
  };
  let batches = new Batches(directory, source, () => world.now);
  t.after(async () => {
    await batches.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const scan = async (repos = [snapshot()]) => {
    const seen = await batches.scan(repos, { sessions: world.sessions, read: world.read });
    const entries = (batches as unknown as { entries: Map<string, { launch?: Promise<void>; work: Promise<void> }> }).entries;
    for (let i = 0; i < 3; i++) {
      await setImmediate();
      for (const entry of entries.values()) { await entry.launch; await entry.work; }
    }
    return seen[0];
  };
  return { world, file, session, pr, scan, snapshot, source, directory, batches: () => batches,
    /** Scans until nothing new starts, and says each issue's state. */
    settle: async () => {
      for (let i = 0; i < 12; i++) { await scan(); world.now += 3000; }
      return Object.fromEntries((await scan()).batch!.issues.map(issue => [issue.number, issue.status === 'asks' ? `asks: ${issue.reason}` : issue.state]));
    },
    reason: async (number: number) => (await scan()).batch!.issues.find(issue => issue.number === number)!.reason,
    merge: (...numbers: number[]) => {
      for (const number of numbers) {
        world.open.delete(number);
        world.outcomes.set(number, 'merged');
      }
      world.sessions = world.sessions.filter(item => !numbers.includes(item.issue!));
      world.fetchedAt = ++world.now;
    },
    later: (ms: number) => { world.fetchedAt = world.now += ms; },
    stored: async () => JSON.parse(await readFile(file, 'utf8')) as Batch,
    restart: async () => { await batches.close(); batches = new Batches(directory, source, () => world.now); } };
}

const refused = (message: RegExp | string) => (error: unknown) => {
  assert.ok(error instanceof Refused, String(error));
  if (typeof message === 'string') assert.equal(error.message, message); else assert.match(error.message, message);
  return true;
};

test('defer persists a stopped job and its waiting descendants, leaving independent work alone', async t => {
  const { world, batches, settle, scan, later, stored, restart, merge } = await setup(t,
    { 1: '', 2: 'Depends on #1', 3: 'Depends on #2', 4: '', 5: 'Depends on #4' });
  world.blocked.set(2, [{ repo: 'o/r', number: 4, open: true }]);
  await batches().start(repo, [1, 2, 3, 4, 5], 'claude');
  await settle();
  const { id } = await stored();
  const defer = { id, defer: 1, affected: [1, 2, 3] };
  await assert.rejects(batches().stop(repo, defer), refused(/no longer/));
  world.sessions = world.sessions.filter(item => item.issue !== 1);
  later(3 * MINUTE);
  const asks = async () => inboxItems({ repos: [await scan()] });
  assert.match((await asks())[0].title, /#2 and #3 wait/);
  await assert.rejects(batches().stop(repo, { ...defer, affected: [1, 2] }), refused(/changed/));
  await assert.rejects(batches().stop(repo, { ...defer, id: 'old' }), refused(/changed/));
  await batches().stop(repo, defer);
  assert.deepEqual((await stored()).issues.filter(issue => issue.deferred).map(issue => issue.number), [1, 2, 3]);
  await restart();
  later(3 * MINUTE);
  assert.deepEqual(await asks(), []);
  merge(4);
  await settle();
  assert.deepEqual(world.launched, ['work 1 claude', 'work 4 claude', 'work 5 claude']);
  merge(5);
  await settle();
  const batch = (await scan()).batch!;
  assert.ok(batch.finished);
  assert.deepEqual(batch.issues.filter(issue => issue.reason === 'deferred').map(issue => issue.number), [1, 2, 3]);
  assert.deepEqual([...world.open], [1, 2, 3]);
  await batches().start(repo, [1], 'claude');
  await assert.rejects(batches().stop(repo, { id, affected: [1], stop: true }), refused(/changed/));
});

test('a fresh agent check protects the root and its waiting descendants even during stale scans', async t => {
  const { batches, world, source, session, settle, scan, snapshot, stored } = await setup(t, { 1: '', 2: 'Depends on #1', 3: 'Depends on #2' });
  world.replies.set(1, { status: 409, message: 'failed' });
  await batches().start(repo, [1, 2, 3], 'codex');
  await settle();
  const before = await stored();
  const request = { id: before.id, defer: 1, affected: [1, 2, 3] };
  world.stale = true;
  world.sessions = [session(2)];
  await scan();
  await assert.rejects(batches().stop(repo, request), refused(/#2 has an active agent/));
  world.sessions = [session(1)];
  await assert.rejects(batches().stop(repo, request), refused(/#1 has an active agent/));
  world.sessions = [];
  // Not listed yet: the owner's own start is under way, here or in another checkout.
  await batches().scan([snapshot(), snapshot('second')], { sessions: [], read: true });
  for (const at of ['checkout#1', 'checkout#3', 'second#2']) {
    world.starting = new Set([at]);
    await assert.rejects(batches().stop(repo, request), refused(new RegExp(`#${at.at(-1)} was just started`)));
  }
  world.starting = new Set(['checkout#4', 'other#1']);
  world.read = false;
  await assert.rejects(batches().stop(repo, request), refused(/verify/));
  assert.deepEqual(await stored(), before);
  source.look = async () => {
    await batches().stop(repo);
    return { sessions: [], read: true };
  };
  await assert.rejects(batches().stop(repo, request), refused(/No batch/));
  assert.deepEqual((await stored()).issues, before.issues);
});

test('individual deferral and confirmed batch stop clear only their own requests', async t => {
  const { world, batches, settle, scan, later, stored } = await setup(t, { 1: '', 2: '' });
  await batches().start(repo, [1, 2], 'codex');
  await settle();
  world.sessions = [];
  later(3 * MINUTE);
  const asks = async () => inboxItems({ repos: [await scan()] }).map(item => item.number);
  const { id } = await stored();
  assert.deepEqual(await asks(), [2, 1]);
  await batches().stop(repo, { id, defer: 1, affected: [1] });
  assert.deepEqual(await asks(), [2]);
  await assert.rejects(batches().stop(repo, { id, stop: true, affected: [1, 2] }), refused(/changed/));
  await batches().stop(repo, { id, stop: true, affected: [2] });
  assert.deepEqual(await asks(), []);
  assert.equal(world.launched.length, 2);
});

test('a failed deferral save reports the problem and retries without relaunching the job', async t => {
  const { world, batches, settle, scan, file, stored } = await setup(t, { 1: '' });
  world.replies.set(1, { status: 409, message: 'failed' });
  await batches().start(repo, [1], 'codex');
  await settle();
  const { id } = await stored();
  await rm(file);
  await mkdir(file);
  await assert.rejects(batches().stop(repo, { id, affected: [1], defer: 1 }), refused(/could not be saved/));
  await rm(file, { recursive: true });
  await scan();
  assert.ok((await stored()).finished);
  assert.equal(world.launched.length, 1);
});

test('a chain starts one after another, each after a merge', async t => {
  const { world, batches, settle, merge, stored } = await setup(t, { 1: '', 2: 'Depends on #1', 3: '' });
  world.blocked.set(3, [{ repo: 'O/R', number: 2, open: true }]);
  assert.deepEqual(await batches().start(repo, [3, 2, 1], 'codex'), { message: 'Batch started with #1, #2, and #3' });
  assert.deepEqual(await settle(), { 1: 'started', 2: 'waiting', 3: 'waiting' });
  merge(1);
  assert.deepEqual(await settle(), { 1: 'merged', 2: 'started', 3: 'waiting' });
  world.inWork.add(3);
  merge(2);
  assert.deepEqual(await settle(), { 1: 'merged', 2: 'merged', 3: 'started' });
  assert.deepEqual(world.launched, ['work 1 codex', 'work 2 codex', 'resume 3 codex']);
  merge(3);
  await settle();
  assert.ok((await stored()).finished);
});

test('links are read when the issue list does not say whether there are any', async t => {
  for (const kind of ['blocked', 'parts'] as const) {
    const { world, batches, settle } = await setup(t, { 1: '', 2: '' });
    world.unsaid = true;
    world[kind].set(2, [{ repo: 'O/R', number: 1, open: true }]);
    world[kind].set(1, [{ repo: 'O/R', number: 9, open: false }]);
    const plan = await batches().preview(repo, [1, 2]);
    assert.deepEqual(plan.issues.map(issue => [issue.number, issue.lane]), [[1, 0], [2, 1]]);
    await batches().start(repo, [1, 2], 'claude');
    assert.deepEqual(Object.values(await settle()).sort(), ['started', 'waiting']);
  }
});

test('independent issues start at once', async t => {
  const { world, batches, settle } = await setup(t, { 1: '', 2: '', 3: '', 4: 'src/a.py', 5: 'src/a.py' });
  await batches().start(repo, [1, 2, 3, 4, 5], 'claude');
  assert.deepEqual(await settle(), { 1: 'started', 2: 'started', 3: 'started', 4: 'started', 5: 'waiting' });
  assert.deepEqual(world.launched.map(line => line.split(' ')[1]), ['1', '2', '3', '4']);
});

test('what can not be ordered or read starts and saves nothing', async t => {
  const { world, batches, scan, file } = await setup(t, { 1: 'Blocked by #2', 2: 'Blocked by #1', 3: 'Depends on o/open#7', 4: 'Depends on o/done#7, #99',
    5: 'Depends on #1', 6: '' });
  const start = (...numbers: number[]) => batches().start(repo, numbers, 'claude');
  await assert.rejects(start(1, 2), refused(/^These issues wait for each other: #1 → #2 → #1\. /));
  await assert.rejects(start(8), refused('#8 is not an open issue'));
  world.blocked.set(6, []);
  await assert.rejects(start(6), refused('Could not read what #6 waits for. Try again in a moment'));
  world.blocked.clear();
  world.off = 'Claude is off';
  await assert.rejects(start(6), refused('Claude is off'));
  world.off = undefined;
  world.fresh = false;
  await assert.rejects(start(6), refused(/no new data/));
  world.fresh = true;
  assert.deepEqual((await batches().preview(repo, [4, 6])).issues.map(issue => [issue.number, issue.lane, issue.after]), [[4, 0, []], [6, 0, []]]);
  assert.equal((await scan()).batch, undefined);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.deepEqual(world.launched, []);
});

test('a dependency left out of the batch warns and does not hold it up', async t => {
  const { batches, settle } = await setup(t, { 1: '', 2: 'Depends on #1', 3: 'Depends on o/open#7' });
  const { warnings, add } = await batches().preview(repo, [2, 3]);
  assert.deepEqual([warnings, add], [['#2 depends on #1, which is open and not in the batch',
    '#3 depends on o/open#7, which is open and not in the batch'], [1]]);
  await batches().start(repo, [2, 3], 'claude');
  assert.deepEqual(await settle(), { 2: 'started', 3: 'started' });
});

test('a part left out of the batch may wait for its parent', async t => {
  const { world, batches, settle } = await setup(t, { 1: '', 2: 'Depends on #1', 3: '' });
  world.parts.set(1, [{ repo: 'o/r', number: 2, open: true }, { repo: 'o/r', number: 3, open: true }]);
  assert.deepEqual((await batches().preview(repo, [1])).warnings, ['#1 waits for its sub-issue #3, which is open and not in the batch']);
  await batches().start(repo, [1, 3], 'claude');
  assert.deepEqual(await settle(), { 3: 'started', 1: 'waiting' });
});

test('closed without a merge keeps later issues waiting', async t => {
  const { world, batches, settle, stored } = await setup(t, { 1: '', 2: 'Depends on #1' });
  await batches().start(repo, [1, 2], 'claude');
  await settle();
  world.open.delete(1);
  world.outcomes.set(1, 'closed');
  world.fetchedAt = ++world.now;
  assert.deepEqual(await settle(), { 1: 'asks: was closed without a merged pull request', 2: 'waiting' });
  // Once per snapshot.
  assert.deepEqual(world.asked, [1]);
  world.sessions = [];
  world.open.add(1);
  assert.deepEqual(await settle(), { 1: 'asks: was closed and opened again', 2: 'waiting' });
  assert.deepEqual(world.launched, ['work 1 claude']);
  assert.equal((await stored()).finished, undefined);
});

test('a stuck issue holds the later ones and says why', async t => {
  const { world, batches, settle, session, pr, later, merge, reason, scan, snapshot } = await setup(t, { 1: '', 2: 'Depends on #1' });
  world.replies.set(1, { status: 409, message: '#1 did not start: Workspace not trusted. Run claude there once.' });
  await batches().start(repo, [1, 2], 'claude');
  const first = async () => {
    const states = await settle();
    assert.equal(states[2], 'waiting');
    return states[1];
  };
  assert.equal(await first(), 'asks: did not start: Workspace not trusted. Run claude there once.');
  // The batch never tries again; it takes over the agent the owner starts.
  assert.deepEqual(world.launched, ['work 1 claude']);
  world.sessions = [session(1)];
  assert.equal(await first(), 'started');
  world.sessions = [session(1, { state: 'waiting', group: 'needs-input' })];
  assert.equal(await first(), 'asks: Claude asks you something');
  world.sessions = [session(1, { state: 'finished', phase: 'mockups' })];
  assert.equal(await first(), 'asks: has mockups to approve');
  // It still runs something of its own, but only the owner can move it on.
  world.sessions = [session(1, { state: 'working', phase: 'mockups' })];
  assert.equal(await first(), 'asks: has mockups to approve');
  for (const state of ['finished', 'working'] as const) {
    world.sessions = [session(1, { state, phase: 'blocked' })];
    assert.equal(await first(), 'asks: Claude needs you to go on');
  }
  world.sessions = [session(1, { state: 'finished', phase: 'idle' })];
  assert.equal(await first(), 'started');
  later(3 * MINUTE);
  assert.equal(await first(), 'asks: its agent stopped without a pull request');
  world.sessions = [session(1, { state: 'finished', phase: 'code-review' })];
  assert.equal(await first(), 'started');
  // Off the page is not gone.
  world.sessions = [session(1, { hidden: true })];
  assert.equal(await first(), 'started');
  world.sessions = [];
  world.prs = [pr(30, 1, { checks: 'pending' })];
  assert.equal(await reason(1), 'PR #30 waits: checks running');
  world.prs = [pr(30, 1, { labels: ['merge:manual'] })];
  assert.equal(await first(), 'asks: PR #30 is ready to merge');
  world.prs = [pr(30, 1, { behind: true })];
  assert.equal(await first(), 'started');
  world.prs = [pr(30, 1, { behind: true, conflicts: true })];
  assert.equal(await first(), 'asks: PR #30 is blocked: conflicts, behind base branch');
  // A failed check is the owner's only when no automatic fix is under way.
  world.prs = [pr(30, 1, { checks: 'fail' })];
  const failing = async (stage?: CiStage) => {
    const ciFixes = stage && [{ pr: 30, head: 'h', issue: 1, stage, attempts: 1, limit: 2 }];
    const { status, ask } = (await scan([{ ...snapshot(), ciFixes }])).batch!.issues[0];
    return ask ? [status, ask.kind, ask.elsewhere] : [status];
  };
  for (const stage of ['checking', 'pending', 'held', 'starting', 'fixing'] as const) assert.deepEqual(await failing(stage), ['running']);
  for (const stage of [undefined, 'off', 'skipped', 'used', 'out', 'failed'] as const) assert.deepEqual(await failing(stage), ['asks', 'pr', true]);
  // A conflict is its agent's too, and the Inbox has a row for it either way.
  world.prs = [pr(30, 1, { conflicts: true, behind: true })];
  const conflicting = async (stage: ConflictStage) => (await scan([{ ...snapshot(),
    conflictFixes: [{ pr: 30, head: 'h', issue: 1, stage, attempts: 1, limit: 5 }] }])).batch!.issues[0];
  for (const stage of ['checking', 'held', 'queued', 'starting', 'fixing'] as const) {
    assert.deepEqual([(await conflicting(stage)).status, (await conflicting(stage)).reason], ['running', 'PR #30 conflicts with main and its agent resolves it']);
  }
  assert.deepEqual((await conflicting('used')).ask?.elsewhere, true);
  world.prs = [pr(30, 1, { checks: 'fail', conflicts: true })];
  assert.deepEqual(await failing('fixing'), ['asks', 'pr', true]);
  // Closed without a merge, with the issue still open.
  world.prs = [];
  world.outcomes.set(1, 'open');
  later(3 * MINUTE);
  assert.equal(await first(), 'asks: its agent stopped without a pull request');
  merge(1);
  assert.deepEqual(await settle(), { 1: 'merged', 2: 'started' });
});

test('a restart never starts an issue twice', async t => {
  const { world, file, batches, settle, stored, restart, session, later } = await setup(t, { 1: '', 2: '', 3: 'Depends on #1' });
  world.during = async number => { assert.equal((await stored()).issues.find(issue => issue.number === number)!.state, 'starting'); };
  await batches().start(repo, [1, 2, 3], 'claude');
  await settle();
  assert.deepEqual(world.launched, ['work 1 claude', 'work 2 claude']);
  await restart();
  assert.deepEqual(await settle(), { 1: 'started', 2: 'started', 3: 'waiting' });
  // As after a crash during both launches. One agent did start.
  const batch = await stored();
  await restart();
  await writeFile(file, JSON.stringify({ ...batch, issues: batch.issues.map(issue => issue.number === 3 ? issue : { ...issue, state: 'starting' }) }));
  world.sessions = [session(1)];
  assert.deepEqual(await settle(), { 1: 'started', 2: 'starting', 3: 'waiting' });
  later(3 * MINUTE);
  const states = await settle();
  assert.match(states[2], /^asks: may not have started, as the dashboard closed/);
  assert.equal((await stored()).issues.find(issue => issue.number === 2)!.state, 'failed');
  assert.equal(world.launched.length, 2);
});

test('nothing starts on missing or old data', async t => {
  const { world, file, batches, settle, reason, restart, stored } = await setup(t, { 1: '' });
  world.stale = true;
  await batches().start(repo, [1], 'claude');
  const held = async (expected: string) => {
    assert.deepEqual(await settle(), { 1: 'waiting' });
    assert.equal(await reason(1), expected);
    assert.deepEqual(world.launched, []);
  };
  await held('waits for new data from GitHub');
  world.stale = false;
  world.paused = true;
  await held('waits for the GitHub limit to reset');
  world.paused = false;
  world.off = 'Claude is being updated';
  await held('Claude is being updated');
  world.off = undefined;
  world.settings = false;
  await held('waits, as settings.json is not valid');
  world.settings = true;
  world.read = false;
  await held('waits for the list of Claude agents');
  world.read = true;
  const text = await readFile(file, 'utf8');
  await restart();
  // Another version's file stays as it is.
  await writeFile(file, text.replace('"v": 1', '"v": 2'));
  const seen = async () => { for (let i = 0; i < 3; i++) await batches().scan([], { sessions: [], read: true }); return batches(); };
  await seen();
  await assert.rejects(batches().start(repo, [1], 'claude'), refused(/^The batch file ~\/\.dev-mods\/batches\/github\.com\/o\/r\.json can't be read/));
  assert.match(await readFile(file, 'utf8'), /"v": 2/);
  // Once it is moved away a batch can start, but not while the file can't be written.
  await rm(file);
  await mkdir(join(file, 'in the way'), { recursive: true });
  await assert.rejects(batches().start(repo, [1], 'claude'), Refused);
  await rm(file, { recursive: true });
  assert.deepEqual(world.launched, []);
  world.now += MINUTE;
  await batches().start(repo, [1], 'claude');
  assert.deepEqual(await settle(), { 1: 'started' });
  assert.equal((await stored()).issues[0].state, 'started');
});

test('a batch that can not be saved starts nothing until it can', async t => {
  const { world, file, batches, settle, reason } = await setup(t, { 1: '' });
  await batches().start(repo, [1], 'claude');
  const text = await readFile(file, 'utf8');
  await rm(file);
  await mkdir(join(file, 'in the way'), { recursive: true });
  assert.deepEqual(await settle(), { 1: 'waiting' });
  assert.equal(await reason(1), 'waits, as the batch could not be saved');
  assert.deepEqual(world.launched, []);
  await rm(file, { recursive: true });
  await writeFile(file, text);
  assert.deepEqual(await settle(), { 1: 'started' });
});

test('a Codex batch also needs the list of Claude agents, unless Claude is off', async t => {
  const { world, batches, settle, reason } = await setup(t, { 1: '' });
  world.read = false;
  await batches().start(repo, [1], 'codex');
  assert.deepEqual(await settle(), { 1: 'waiting' });
  assert.equal(await reason(1), 'waits for the list of Claude agents');
  assert.deepEqual(world.launched, []);
  world.claude = false;
  world.now += MINUTE;
  assert.deepEqual(await settle(), { 1: 'started' });
  assert.deepEqual(world.launched, ['work 1 codex']);
});

test('a start that may still happen is never repeated', async t => {
  const { world, batches, settle, session } = await setup(t, { 1: '', 2: '' });
  world.replies.set(1, { status: 502, message: '#1 took too long and may still start. Look at the Agents tab first.', maybe: true });
  world.replies.set(2, { status: 409, message: 'GitHub limit reached' });
  // The limit is reached while the agent is being started.
  world.during = async () => { world.paused = true; };
  await batches().start(repo, [1, 2], 'claude');
  await settle();
  world.paused = false;
  world.now += MINUTE;
  const states = await settle();
  assert.match(states[1], /^asks: took too long and may still start/);
  assert.equal(world.launched.filter(line => line === 'work 1 claude').length, 1);
  // A start that GitHub's limit refused comes again.
  world.during = async () => {};
  world.replies.delete(2);
  world.paused = false;
  world.now += MINUTE;
  assert.equal((await settle())[2], 'started');
  world.sessions.push(session(1));
  assert.equal((await settle())[1], 'started');
});

const reading = (minutes: number, remaining: number, now: number): ToolLimits => ({
  id: 'claude', name: 'Claude', state: 'ok', windows: [{ id: 'w', label: minutes === 300 ? '5-hour' : 'Weekly',
    minutes, remaining, readAt: now, resetsAt: now + MINUTE }],
});

test('holds each launch until reset, even when usage changes during the session check', async t => {
  const { world, batches, scan, source, later, stored, restart } = await setup(t, { 1: '', 2: '', 3: 'Depends on #2' });
  let tool = reading(300, 21, world.now);
  source.usage.current = () => [tool];
  await batches().start(repo, [1, 2, 3], 'claude');
  await scan();
  assert.deepEqual(world.launched, ['work 1 claude']);
  const look = source.look;
  source.look = () => { tool = reading(300, 19, world.now); return look(); };
  await scan();
  source.look = look;
  const held = await scan();
  assert.deepEqual(held.batch!.issues.map(i => i.status), ['running', 'waiting', 'waiting']);
  assert.match(held.batch!.issues[1].reason, /^Waiting for limit reset at /);
  assert.equal(held.batch!.issues[2].reason, 'waits for #2');
  assert.match(inboxItems({ repos: [held] })[0].title, /Claude 5-hour 81% used, above 80% .*#2$/);
  assert.equal('hold' in (await stored()).issues[1], false);
  await restart();
  later(MINUTE - 1);
  await scan();
  assert.deepEqual(world.launched, ['work 1 claude']);
  later(1);
  assert.deepEqual(inboxItems({ repos: [await scan()] }), []);
  await scan();
  assert.deepEqual(world.launched, ['work 1 claude', 'work 2 claude']);
});

test('weekly waits leave other tools free and respect manual starts and Stop', async t => {
  const { world, batches, source, snapshot, session, scan, restart } = await setup(t, { 1: '', 2: '' });
  const other = { ...repo, folder: 'other', name: 'other' };
  world.limit = 1;
  source.usage.current = () => [reading(10080, 9, world.now)];
  await batches().start(repo, [1, 2], 'claude');
  await batches().start(other, [2], 'codex');
  const seen = await scan([snapshot(), { ...snapshot('other'), name: 'other' }]);
  assert.match(inboxItems({ repos: [seen] })[0].title, /Weekly 91% used, above 90% .*#1 and #2/);
  await restart();
  assert.deepEqual(world.launched, ['work 2 codex']);
  world.sessions = [session(1)];
  world.limit = undefined;
  await scan();
  assert.equal((await scan()).batch!.issues[0].state, 'started');
  await batches().stop(repo);
  assert.deepEqual(inboxItems({ repos: [await scan()] }), []);
});

test('a saved batch waits through an update, its first high reading and the reset', async t => {
  const { world, source, batches, scan, restart, later } = await setup(t, { 1: '', 2: '' });
  await batches().start(repo, [1, 2], 'claude');
  await restart();
  const updates = { busy: true, tool: () => ({ found: { path: '/claude', version: '1', install: 'native' as const }, on: true }) };
  const windows = reading(10080, 5, world.now).windows;
  const usage = new UsageReader({ updates, now: () => world.now, context: {} as UsageOptions['context'],
    adapters: [{ id: 'claude', name: 'Claude', limits: async () => windows }] as UsageOptions['adapters'] });
  source.usage = usage;
  usage.refresh();
  await usage.idle();
  assert.equal((await scan()).batch!.issues[0].reason, 'Reading Claude limits');
  updates.busy = false;
  usage.refresh();
  await usage.idle();
  assert.equal((await scan()).batch!.issues[0].hold?.used, 95);
  assert.deepEqual(world.launched, []);
  later(MINUTE);
  await scan();
  assert.deepEqual(world.launched, ['work 1 claude']);
  source.usage.reading = () => true;
  source.settings = async () => ({ limits: { fiveHourStartBelow: 100, weeklyStartBelow: 100 } });
  await scan();
  assert.deepEqual(world.launched, ['work 1 claude', 'work 2 claude']);
});

test('waits for a pending read, then allows missing numbers and rechecks machine settings', async t => {
  const { world, source, batches, scan } = await setup(t, { 1: '', 2: '' });
  source.usage.reading = () => true;
  await batches().start(repo, [1, 2], 'claude');
  assert.equal((await scan()).batch!.issues[0].reason, 'Reading Claude limits');
  assert.deepEqual(world.launched, []);
  source.usage.reading = () => false;
  source.usage.current = () => [{ id: 'claude', name: 'Claude', state: 'none', windows: [] }];
  await scan();
  source.usage.current = () => [reading(10080, 30, world.now)];
  source.settings = async () => ({ limits: { weeklyStartBelow: 60 } });
  assert.equal((await scan()).batch!.issues[1].hold?.threshold, 60);
  source.settings = async () => ({ limits: { weeklyStartBelow: 100 } });
  await scan();
  assert.deepEqual(world.launched, ['work 1 claude', 'work 2 claude']);
});

/** Limits of both CLIs, read now. */
const both = (claude: number, codex: number, now: number, resetsAt = now + 300 * MINUTE): ToolLimits[] => (['claude', 'codex'] as const).map(id => ({
  id, name: id, state: 'ok', windows: [{ id: 'w', label: '5-hour', minutes: 300, remaining: id === 'claude' ? claude : codex, readAt: now, resetsAt }] }));

test('an Auto batch picks the CLI for each issue, also after a restart', async t => {
  const { world, batches, scan, source, stored, restart } = await setup(t, { 1: '', 2: '', 3: '' });
  let limits = both(80, 40, world.now);
  source.usage.current = () => limits;
  await batches().start(repo, [1, 2, 3], 'codex', true);
  await scan();
  // What changes while the sessions are listed counts too.
  const { look } = source;
  source.look = () => { limits = both(30, 60, world.now); return look(); };
  await scan();
  source.look = look;
  await restart();
  // A near tie goes to the last manual choice.
  limits = both(64, 60, world.now);
  await scan();
  assert.deepEqual(world.launched, ['work 1 claude', 'work 2 codex', 'work 3 codex']);
  const batch = await stored();
  assert.deepEqual([batch.auto, batch.host], [true, 'codex']);
});

test('an Auto batch waits only when every CLI is over its threshold', async t => {
  const { world, batches, scan, source } = await setup(t, { 1: '', 2: '' });
  const weekly = (limits: ToolLimits[]) => limits.map(tool => tool.id === 'codex'
    ? { ...tool, windows: tool.windows.map(item => ({ ...item, label: 'Weekly', minutes: 10080 })) } : tool);
  // Claude has more room, but its 5-hour threshold holds it; Codex may start.
  source.usage.current = () => weekly(both(18, 12, world.now));
  await batches().start(repo, [1, 2], 'claude', true);
  await scan();
  assert.deepEqual(world.launched, ['work 1 codex']);
  source.usage.current = () => weekly(both(3, 9, world.now));
  const held = await scan();
  assert.equal(held.batch!.issues[1].holder, 'codex');
  assert.match(inboxItems({ repos: [held] })[0].title, /^Codex Weekly 91% used/);
  assert.deepEqual(world.launched, ['work 1 codex']);
});

test('an Auto batch starts the CLI that is on and waits while none is', async t => {
  const { world, batches, scan, source, reason } = await setup(t, { 1: '' });
  const off = new Set(['claude', 'codex']);
  source.unavailable = host => off.has(host) ? `${host} is off` : undefined;
  await assert.rejects(batches().start(repo, [1], 'claude', true), refused('claude is off'));
  off.clear();
  await batches().start(repo, [1], 'claude', true);
  off.add('claude').add('codex');
  assert.equal(await reason(1), 'claude is off');
  off.delete('codex');
  source.usage.reading = host => host === 'codex';
  assert.equal(await reason(1), 'Reading Codex limits');
  source.usage.reading = () => false;
  await scan();
  assert.deepEqual(world.launched, ['work 1 codex']);
});

test('the cap counts every batch', async t => {
  const { world, batches, snapshot, pr, source } = await setup(t, { 1: '', 2: '' });
  const other = { ...repo, folder: 'other', name: 'other' };
  world.limit = 2;
  const start = source.start;
  source.start = async request => { const reply = await start(request); world.sessions.at(-1)!.repo = request.repo.folder; return reply; };
  await batches().start(repo, [1, 2], 'claude');
  await batches().start(other, [1, 2], 'claude');
  const rounds = async () => {
    let seen: RepoSnapshot[] = [];
    for (let i = 0; i < 6; i++) {
      seen = await batches().scan([snapshot(), { ...snapshot('other'), name: 'other', prs: [] }], { sessions: world.sessions, read: true });
      for (const entry of (batches() as unknown as { entries: Map<string, { launch?: Promise<void> }> }).entries.values()) await entry.launch;
    }
    return seen.map(item => item.batch!.issues.map(issue => issue.state === 'waiting' ? issue.reason : issue.state));
  };
  const held = 'waits for a free place, with 2 at once';
  assert.deepEqual(await rounds(), [['started', held], ['started', held]]);
  const { atOnce, free } = await batches().preview(repo, [2]);
  assert.deepEqual([atOnce, free], [2, 0]);
  // An open pull request frees its place.
  world.prs = [pr(30, 1)];
  world.sessions[0].state = 'finished';
  assert.deepEqual(await rounds(), [['started', 'started'], ['started', held]]);
  world.limit = undefined;
  assert.deepEqual(await rounds(), [['started', 'started'], ['started', 'started']]);
});

test('work under way is adopted', async t => {
  const { world, batches, settle, session, pr } = await setup(t, { 1: '', 2: '', 3: 'Depends on #1', 4: '' });
  world.sessions = [session(1), session(4, { host: 'codex', limited: true, state: 'finished' })];
  world.prs = [pr(30, 2), pr(31, 4, { fork: true })];
  await batches().start(repo, [1, 2, 3, 4], 'claude');
  assert.deepEqual(await settle(), { 1: 'started', 2: 'started', 3: 'waiting', 4: 'started' });
  assert.deepEqual(world.launched, ['work 4 claude']);
});

test('stop holds a start that is due', async t => {
  const { world, batches, settle, stored, source, restart, merge } = await setup(t, { 1: '', 2: '', 3: 'Depends on #1' });
  await batches().start(repo, [1, 2, 3], 'claude');
  await assert.rejects(batches().start(repo, [1], 'claude'), refused('A batch is already running in checkout. Stop it first'));
  // The stop comes while the launch looks at the sessions.
  source.look = async () => {
    await batches().stop(repo);
    return { sessions: [], read: true };
  };
  assert.deepEqual(await settle(), { 1: 'waiting', 2: 'waiting', 3: 'waiting' });
  assert.deepEqual(world.launched, []);
  assert.ok((await stored()).stopped);
  await assert.rejects(batches().stop(repo), refused('No batch is running in checkout'));
  await restart();
  merge(1);
  assert.equal((await settle())[3], 'waiting');
  source.look = async () => ({ sessions: world.sessions, read: true });
  await batches().start(repo, [2, 3], 'claude');
  assert.deepEqual(await settle(), { 2: 'started', 3: 'started' });
});

test('closing waits for a start under way and begins no other', async t => {
  const { world, file, batches, snapshot } = await setup(t, { 1: '', 2: '' });
  await batches().start(repo, [1, 2], 'claude');
  const begun = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  world.during = async () => { begun.resolve(); await finish.promise; };
  await batches().scan([snapshot()], { sessions: [], read: true });
  await begun.promise;
  const closed = batches().close();
  finish.resolve();
  await closed;
  await batches().scan([snapshot()], { sessions: [], read: true });
  assert.deepEqual((JSON.parse(await readFile(file, 'utf8')) as Batch).issues.map(issue => issue.state), ['started', 'waiting']);
  assert.deepEqual(world.launched, ['work 1 claude']);
});
