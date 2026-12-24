import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inboxItems } from '../server/inbox.ts';
import { sampleSessions, sampleSnapshot } from '../server/sample.ts';
import { merge, type Place } from '../server/sessions.ts';
import { join } from 'node:path';

const now = Date.UTC(2030, 0, 1);

test('producers build each kind and drop gone causes', () => {
  const repos = sampleSnapshot(now);
  const items = inboxItems({ repos, sessions: sampleSessions(now) });
  assert.deepEqual(items.map(item => item.kind),
    ['conflict', 'agent-waiting', 'agent-cache', 'ci-failing', 'batch-limit', 'agent-resume', 'batch', 'mockups', 'agent-stalled', 'agent-cache', 'pr-ready', 'batch', 'ci-failing']);
  assert.deepEqual(items.map(item => item.since), [...items.map(item => item.since)].sort((a, b) => b - a));
  const [, , , , , , , , , , pr, , ci] = items;
  assert.deepEqual(pr.action, { type: 'merge', folder: 'garden', number: 8, head: 'sample-8' });
  assert.equal(pr.title, 'Add the watering schedule');
  assert.deepEqual([ci.id, ci.repo, ci.title], ['ci-failing:atlas:1', 'atlas', 'Tests failed on main']);
  const [atlas, garden] = repos;
  atlas.runs!.push({ ...atlas.runs![0], id: 9, state: 'pass', createdAt: new Date(now).toISOString() });
  garden.prs![0].labels = ['merge:auto'];
  garden.prs!.find(item => item.number === 10)!.checks = 'pass';
  atlas.flights!.conflicts = [];
  garden.batch = undefined;
  assert.deepEqual(inboxItems({ repos, sessions: [] }), []);
});

test('reports held issues once per batch across checkouts and clears the notice when the wait ends', () => {
  const [, garden] = sampleSnapshot(now);
  const batch = garden.batch!;
  const hold = { label: '5-hour', used: 93, threshold: 80, readAt: now };
  batch.issues = [1, 2].map(number => ({ number, title: '', lane: 0, state: 'waiting', status: 'waiting', after: [], hold, reason: '' }));
  const notices = () => inboxItems({ repos: [garden, { ...garden, folder: 'copy' }] }).filter(item => item.kind === 'batch-limit');
  assert.equal(notices().length, 1);
  const [notice] = notices();
  assert.match(notice.title, /Claude 5-hour 93% used, above 80% .*time unknown.*#1 and #2/);
  assert.equal(notice.action.type, 'repo');
  hold.used++;
  assert.equal(notices()[0].id, notice.id);
  batch.stopped = now;
  assert.deepEqual(notices(), []);
  delete batch.stopped;
  for (const issue of batch.issues) delete issue.hold;
  assert.deepEqual(notices(), []);
});

test('the sample shows every way an agent can wait', () => {
  const found = sampleSessions(now).flatMap(({ waits }) => waits ? [`${waits.state} ${waits.on?.kind ?? ''}`.trim()] : []);
  for (const wait of ['running subagent', 'running command', 'stalled subagent', 'none', 'unknown']) assert.ok(found.includes(wait), wait);
});

test('a sample agent starts waiting every other half minute', () => {
  const waiting = (at: number) => inboxItems({ repos: [], sessions: sampleSessions(at) })
    .filter(item => item.id.startsWith('agent-waiting:claude:sample-6')).length;
  assert.deepEqual([waiting(now), waiting(now + 30000), waiting(now + 60000)], [0, 1, 0]);
});

test('a stalled agent asks without saying what it ran, and each stall is an item of its own', () => {
  const on = { id: 'a1', kind: 'subagent' as const, description: 'secret words', type: 'secret:reviewer', state: 'failed' as const, endedAt: 70 };
  const stalled = (since: number, at = 10) => inboxItems({ repos: [], sessions: [{ host: 'claude', id: 'one', state: 'finished', group: 'needs-input', phase: 'stalled',
    last: 'finished', at, repo: 'atlas', issue: 12, limited: false, work: [on], waits: { state: 'stalled', on, since } }] });
  assert.deepEqual(stalled(70), [{ id: 'agent-stalled:claude:one:10', kind: 'agent-stalled', repo: 'atlas', place: undefined, number: 12,
    title: 'Claude stalled: what it waited on is over', since: 70, action: { type: 'agents' } }]);
  // The same stall, whose end is known better by now, and the stall of a later turn.
  assert.equal(stalled(80)[0].id, stalled(70)[0].id);
  assert.notEqual(stalled(80, 20)[0].id, stalled(80)[0].id);
});

test('each question of an agent is an item of its own', () => {
  const session = { host: 'claude' as const, id: 'a', state: 'waiting' as const, group: 'needs-input' as const, last: 'waiting', at: now, limited: false };
  const id = (asks?: string[]) => inboxItems({ repos: [], sessions: [{ ...session,
    asks: asks?.map(ask => ({ id: ask, at: now, kind: 'permission' as const, tool: 'Bash', text: 'ls' })) }] })[0].id;
  assert.deepEqual([id(), id(['one', 'two']), id(['two'])], ['agent-waiting:claude:a', 'agent-waiting:claude:a:one', 'agent-waiting:claude:a:two']);
});

test('merged sessions give one ask per cause beside manual merge and CI, and the next turn clears it', () => {
  const root = join(import.meta.dirname, 'atlas');
  const url = 'https://github.com/example/atlas/issues/12';
  const post = `${url}#issuecomment-1`;
  const place: Place = { repo: { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' }, path: root,
    worktrees: [], issues: [{ number: 12, url, title: 'Map', labels: [], assignees: [], milestone: '', status: '' }],
    fetchedAt: 500, mockups: new Map([[12, { url: post, at: 150, answered: false }]]) };
  const thread = { id: 'one', name: 'atlas-12', cwd: root, state: 'finished' as const, at: 300, turnAt: 100 };
  const notes = [{ repo: 'github.com/example/atlas', number: 12, kind: 'mockups', at: 200 }];
  const [atlas, garden] = sampleSnapshot(now);
  atlas.flights = undefined;
  garden.flights = undefined;
  garden.batch = undefined;
  // Its own failing PR item is tested apart.
  garden.prs!.find(item => item.number === 10)!.checks = 'pass';
  const kinds = (current: import('../server/threads.ts').LiveThread, flow = notes) => inboxItems({ repos: [atlas, garden],
    sessions: merge([], undefined, [place], 600, [current, { ...current, id: 'two' }], flow) }).map(item => item.kind).sort();
  assert.deepEqual(kinds(thread), ['ci-failing', 'mockups', 'pr-ready']);
  assert.deepEqual(kinds({ ...thread, state: 'working' as never, turnAt: 400 }), ['ci-failing', 'pr-ready']);
  assert.deepEqual(kinds(thread, []), ['agent-resume', 'ci-failing', 'pr-ready']);
  place.prs = [{ ...garden.prs![0], closes: [url] }];
  assert.deepEqual(kinds(thread, []), ['ci-failing', 'pr-ready']);
});

test('conflict appears once and clears, with one fix for each applicable open issue', () => {
  const [repo] = sampleSnapshot(now);
  const conflicts = () => inboxItems({ repos: [repo] }).filter(item => item.kind === 'conflict');
  const [item] = conflicts();
  assert.equal(conflicts().length, 1);
  assert.equal(item.title, 'issue/2-coastline and issue/12-map-export conflict in src/atlas/map.py');
  assert.deepEqual(item.action, { type: 'conflict', folder: 'atlas', conflict: repo.flights!.conflicts[0], issues: [2] });
  repo.issues!.push({ ...repo.issues![0], number: 12 });
  assert.deepEqual(conflicts()[0].action, { ...item.action, issues: [2, 12] });
  repo.issues = [];
  assert.deepEqual(conflicts()[0].action, { ...item.action, issues: [] });
  repo.flights!.conflicts = [];
  assert.equal(repo.flights!.landed?.length, 1);
  assert.deepEqual(conflicts(), []);
});

test('a stopped Merge ready run asks once, until its pull request moves on or a new run starts', () => {
  const [, garden] = sampleSnapshot(now);
  garden.mergeStopped = { v: 1, at: now, kind: 'stopped', via: 'merge-ready', branch: 'issue/6-watering', pr: 8, head: 'sample-8', error: 'checks failing' };
  const found = (more = {}) => inboxItems({ repos: [{ ...garden, ...more }] }).filter(item => item.kind === 'merge-stopped');
  assert.deepEqual(found(), [{ id: `merge-stopped:garden#8:${now}`, kind: 'merge-stopped', repo: 'garden', number: 8,
    title: 'Merge ready stopped: checks failing', since: now, action: { type: 'repo', folder: 'garden' } }]);
  for (const more of [{ mergeRun: { queue: [8], step: '' } }, { prs: [] }, { prs: undefined },
    { prs: garden.prs!.map(pr => ({ ...pr, head: 'newer' })) }]) assert.deepEqual(found(more), []);
});

test('a stuck batch issue names what waits for it', () => {
  const [, garden] = sampleSnapshot(now);
  const { batch } = garden;
  const items = (more: object = {}) => inboxItems({ repos: [{ ...garden, prs: [], runs: [], batch, ...more }] })
    .filter(item => item.kind === 'batch');
  assert.deepEqual(items().map(({ id, title, number, since, action }) => ({ id, title, number, since, action })), [
    { id: 'batch:sample#4:stopped:-', title: 'Its agent stopped without a pull request · #18 waits for it', number: 4,
      since: now - 9 * 60000, action: { type: 'repo', folder: 'garden' } },
    { id: 'batch:sample#15:failed:-', title: 'Did not start: Workspace not trusted. Run claude there once.', number: 15,
      since: now - 94 * 60000, action: { type: 'repo', folder: 'garden' } }]);
  // Everything behind it waits too; without any, the agent's own item is enough.
  const issues = batch!.issues.map(issue => issue.number === 17 ? { ...issue, after: [{ number: 18, why: 'link' as const }] } : issue);
  const [last] = issues.splice(issues.findIndex(issue => issue.number === 17), 1);
  assert.match(items({ batch: { ...batch, issues: [...issues, last] } })[0].title, /#18 and #17 wait for it$/);
  assert.deepEqual(items({ batch: { ...batch, issues: issues.filter(issue => issue.number !== 18) } }).map(item => item.number), [15]);
  assert.deepEqual(items({ batch: undefined, batchError: 'No' }).map(({ id, title }) => [id, title]), [['batch-file:garden', 'No']]);
});

test('a failing issue PR asks the owner only when no automatic fix is under way', () => {
  const [, garden] = sampleSnapshot(now);
  const found = (stage?: import('../types.ts').CiStage) => {
    const fix = stage && { pr: 10, head: 'sample-10', issue: 7, stage, attempts: 2, limit: 2, workflow: 'Tests',
      host: 'claude' as const, reason: 'no model', url: 'https://example.test/actions/runs/1' };
    return inboxItems({ repos: [{ ...garden, ciFixes: fix ? [fix] : undefined }] }).find(item => item.kind === 'ci-failing')!;
  };
  const fixing = found('fixing');
  assert.deepEqual([fixing.title, fixing.fixing, fixing.action, fixing.id],
    ['Tests failed · Claude is fixing it', true, { type: 'agents' }, 'ci-failing:garden#10:sample-10:agent']);
  for (const stage of ['checking', 'pending', 'held', 'starting'] as const) assert.equal(found(stage).fixing, true);
  const out = found('out');
  assert.deepEqual([out.title, out.fixing, out.id, out.action.type],
    ['Tests failed on #10 · the automatic fixes ran out (2 of 2)', undefined, 'ci-failing:garden#10:sample-10:owner', 'link']);
  assert.match(found('used').title, /ended without a new commit/);
  assert.match(found('failed').title, /did not start: no model/);
  assert.deepEqual(found().action, { type: 'link', url: 'https://github.com/example/garden/pull/10' });
});

test('a session whose pull request closed asks nothing', () => {
  const session = { host: 'codex' as const, id: 'a', state: 'working' as const, group: 'completed' as const, last: 'working', at: now,
    repo: 'atlas', issue: 2, phase: 'pr-closed' as const, closedPr: { number: 3, merged: false, branch: 'issue/2-x' }, limited: false };
  assert.deepEqual(inboxItems({ repos: [], sessions: [session] }), []);
});

test('a sent review asks for a resume once the agent\'s turn is over', () => {
  const waiting = { reviews: [71, 72], comments: 4, url: 'https://github.com/example/garden/pull/8#pullrequestreview-71', since: 9 };
  const repo = { folder: 'garden', host: 'github.com', owner: 'example', name: 'garden', reviews: [{ pr: 8, rev: 3, comments: 0, waiting }, { pr: 9, rev: 1, comments: 2 }],
    prs: [{ number: 8, branch: 'issue/6-watering', closes: [], fork: false, checks: 'pass', labels: [], merge: { state: 'waiting', reasons: [] } }],
    issues: [{ number: 6, url: 'https://github.com/example/garden/issues/6' }] } as unknown as RepoSnapshot;
  const agent = { host: 'claude', id: 'one', state: 'working', group: 'working', last: 'working', at: 5, repo: 'garden', issue: 6, limited: false } as Session;
  const item = { id: 'review-sent:garden#8:71-72', kind: 'review-sent', repo: 'garden', number: 8, title: 'Your review of PR #8 waits for the agent', since: 9,
    action: { type: 'repo', folder: 'garden' } };
  assert.deepEqual(inboxItems({ repos: [repo], sessions: [] }), [item]);
  assert.deepEqual(inboxItems({ repos: [repo], sessions: [agent] }), [{ ...item, fixing: true }]);
  assert.deepEqual(inboxItems({ repos: [{ ...repo, issues: [] }], sessions: [] }), []);
});
