import { expect, it } from 'vitest';
import type { InboxItem, Pr, Repo, Session, WorkIssue } from './state';
import { answerable, inStage, matches, tabCounts, workItems } from './work';

const issue = (number: number, more: Partial<WorkIssue> = {}): WorkIssue => ({ number, title: `Issue ${number}`,
  url: `https://github.com/o/atlas/issues/${number}`, labels: [], assignees: [], milestone: '', createdAt: '', status: '', inWork: false, notes: [], ...more });
const pr = (number: number, branch: string, more: Partial<Pr> = {}): Pr => ({ number, title: `Change ${number}`, branch, base: 'main', head: `head-${number}`,
  url: `https://github.com/o/atlas/pull/${number}`, author: 'me', review: '', checks: 'pass', isDraft: false, conflicts: false, behind: false,
  mergeState: 'CLEAN', closes: [], labels: [], merge: { state: 'waiting', reasons: ['checks running'] }, ...more });
const session = (id: string, more: Partial<Session> = {}): Session => ({ host: 'claude', id, state: 'working', group: 'working', last: 'working',
  at: 1000, repo: 'atlas', limited: false, ...more });
const repo = (more: Partial<Repo> = {}): Repo => ({ folder: 'atlas', host: 'github.com', owner: 'o', name: 'atlas', ...more });
const ask = (kind: InboxItem['kind'], id: string, more: Partial<InboxItem> = {}): InboxItem =>
  ({ id, kind, repo: 'atlas', title: 'Asks', since: 2000, action: { type: 'agents' }, ...more });

it('joins an issue, its agent, its pull request and what it asks into one row', () => {
  const items = workItems({ repos: [repo({ issues: [issue(2)], prs: [pr(3, 'issue/2-map')] })], sessions: [session('a', { issue: 2 })],
    inbox: [ask('agent-waiting', 'agent-waiting:claude:a', { number: 2 }), ask('pr-ready', 'pr-ready:atlas#3', { number: 3 })] });
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ key: 'atlas#2', stage: 'needs', at: 2000 });
  expect([items[0].prs.length, items[0].sessions.length, items[0].asks.length]).toEqual([1, 1, 2]);
});

it('finds the agent of a question, whose ID ends with that of the question', () => {
  const [first, second] = workItems({ repos: [repo({ issues: [issue(2), issue(3)] })], sessions: [session('a', { issue: 2 }), session('ab', { issue: 3 })],
    inbox: [ask('agent-waiting', 'agent-waiting:claude:ab:q'), ask('agent-waiting', 'agent-waiting:claude:a:q')] });
  expect([first.asks[0].id, second.asks[0].id]).toEqual(['agent-waiting:claude:a:q', 'agent-waiting:claude:ab:q']);
});

it('only one agent of an issue takes a message, and none beside a working one', () => {
  const ids = (...sessions: Partial<Session>[]) => answerable(workItems({ repos: [repo({ issues: [issue(2)] })],
    sessions: sessions.map((more, index) => session(String(index), { issue: 2, ...more })) })[0]).map(item => item.id);
  const rested = { state: 'ended', group: 'completed', replies: true } as const;
  const idle = { state: 'finished', group: 'review', replies: true } as const;
  expect(ids(idle)).toEqual(['0']);
  expect(ids({ ...rested, at: 1 }, { ...rested, at: 2 })).toEqual(['1']);
  expect(ids(rested, idle)).toEqual(['1']);
  expect(ids(idle, {})).toEqual([]);
  expect(ids(idle, { limited: true })).toEqual(['0']);
  const asks = [{ id: 'q', at: 1, kind: 'permission' as const, tool: 'Bash', text: 'ls' }];
  expect(ids(idle, { state: 'waiting', group: 'needs-input', asks })).toEqual(['1']);
});

it('never mixes up a pull request and an issue with the same number', () => {
  const items = workItems({ repos: [repo({ issues: [issue(3)], prs: [pr(3, 'topic')] })], inbox: [ask('pr-ready', 'r', { number: 3 })] });
  expect(items.map(item => [item.key, item.stage])).toEqual([['atlas#3', 'todo'], ['atlas!3', 'needs']]);
});

it('keeps every session and Inbox item, whatever it belongs to', () => {
  const items = workItems({ repos: [repo({ issues: [] })], sessions: [session('a', { repo: undefined, folder: 'notes' }),
    session('b', { issue: 12, branch: 'issue/12-map-export' }), session('c', { repo: 'gone', issue: 4 })],
    inbox: [ask('ci-failing', 'x'), ask('update-failed', 'u', { repo: undefined, place: 'Tools' }), ask('merge-stopped', 'm', { number: 99 })] });
  expect(items.map(item => [item.place, item.title, item.stage])).toEqual([['notes', 'Agent session', 'working'],
    ['atlas', 'Map export', 'working'], ['gone', 'Agent session', 'working'], ['atlas', 'Asks', 'needs'], ['Tools', 'Asks', 'needs'], ['atlas', 'Asks', 'needs']]);
});

it('puts each row in one stage', () => {
  const stage = (more: Partial<WorkIssue>, sessions: Partial<Session>[] = [], prs: Pr[] = [], inbox: InboxItem[] = []) =>
    workItems({ repos: [repo({ issues: [issue(2, more)], prs })], sessions: sessions.map((item, index) => session(String(index), { issue: 2, ...item })), inbox })[0].stage;
  expect(stage({})).toBe('todo');
  expect(stage({ inWork: true })).toBe('paused');
  expect(stage({}, [{}])).toBe('working');
  expect(stage({}, [{ group: 'review', phase: 'idle' }])).toBe('paused');
  expect(stage({}, [{ group: 'review', phase: 'pr-open' }], [pr(3, 'issue/2-map')])).toBe('pr');
  // A mockup review without a link has no Inbox item, but still needs the owner.
  expect(stage({}, [{ group: 'needs-input', phase: 'mockups' }])).toBe('needs');
  expect(stage({}, [{ group: 'completed', phase: 'done' }])).toBe('done');
  // Neither an ended session nor a Codex one from elsewhere holds the issue.
  expect(stage({}, [{ group: 'completed', state: 'ended' }])).toBe('todo');
  expect(stage({}, [{ group: 'review', limited: true }])).toBe('todo');
  // An automatic fix asks nothing of the owner yet.
  expect(stage({}, [], [pr(3, 'issue/2-map')], [ask('ci-failing', 'f', { number: 3, fixing: true })])).toBe('working');
});

it('names the most pressing thing first', () => {
  const [item] = workItems({ repos: [repo({ issues: [issue(2)], prs: [pr(3, 'issue/2-map')] })], sessions: [session('a', { issue: 2 })],
    inbox: [ask('batch', 'b', { number: 2 }), ask('ci-failing', 'f', { number: 3, fixing: true }), ask('agent-waiting', 'agent-waiting:claude:a')] });
  expect(item.asks.map(entry => entry.kind)).toEqual(['agent-waiting', 'batch', 'ci-failing']);
});

it('orders, counts and filters', () => {
  const items = workItems({ repos: [repo({ issues: [issue(1, { updatedAt: '2026-01-01' }), issue(2, { updatedAt: '2026-01-02' })],
    prs: [pr(8, 'x', { updatedAt: '2026-01-05' }), pr(9, 'y', { merge: { state: 'ready', reasons: [] }, updatedAt: '2026-01-01' })] })],
    sessions: [session('a', { issue: 5 }), session('b', { issue: 6, state: 'ended', group: 'completed' })] });
  expect(inStage(items, 'todo').map(item => item.number)).toEqual([2, 1]);
  expect(inStage(items, 'pr').map(item => item.number)).toEqual([9, 8]);
  expect(tabCounts(items)).toEqual({ inbox: 0, agents: 1, pulls: 2, issues: 2 });
  const found = (text: string, folder = '') => items.filter(item => matches(item, text, folder)).map(item => item.number);
  expect(found('')).toHaveLength(6);
  expect(found('change #9')).toEqual([9]);
  expect(found('', 'other')).toEqual([]);
});

it('puts a cache warning on its agent row, behind anything more pressing', () => {
  const warning = ask('agent-cache', 'agent-cache:claude:a:500', { number: 2 });
  const rows = (inbox: InboxItem[]) => workItems({ repos: [repo({ issues: [issue(2)] })],
    sessions: [session('a', { issue: 2, group: 'review', idleSince: 500 })], inbox });
  expect(rows([warning]).map(item => [item.key, item.stage])).toEqual([['atlas#2', 'needs']]);
  expect(rows([warning, ask('agent-resume', 'agent-resume:claude:a')])[0].asks.map(entry => entry.kind))
    .toEqual(['agent-resume', 'agent-cache']);
});
