import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentStops, asksOwner, COMPLETE } from '../server/agentStops.ts';
import type { ActivityLine, RepoSnapshot, Session } from '../types.ts';

const repo = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas', issues: [], prs: [], fetchedAt: 1000 } as unknown as RepoSnapshot;
const row = (more: Partial<Session> = {}): Session => ({ host: 'claude', id: 'one', state: 'finished', group: 'completed', last: 'finished',
  at: 1, repo: 'atlas', issue: 12, name: 'atlas-12', phase: 'pr-closed', closedPr: { number: 30, merged: true, branch: 'issue/12-map' },
  limited: false, actions: ['terminal', 'stop'], ...more });

function setup(sessions: Session[], options: { read?: boolean; failure?: number; attached?: string[]; list?: boolean; unseen?: boolean; now?: number;
  during?: (id: string) => void } = {}) {
  const stopped: string[] = [];
  const lines: Omit<ActivityLine, 'v' | 'at'>[] = [];
  let looks = 0;
  const stops = new AgentStops({
    look: async () => { looks++; return { read: options.read ?? true, sessions }; },
    act: async (host, id, ready) => {
      if (!await ready()) return { status: 409, body: { message: 'That agent went on' } };
      options.during?.(id);
      stopped.push(`${host}:${id}`);
      return options.failure ? { status: options.failure, body: { message: 'Claude did not stop: no answer' } } : { status: 200, body: { message: 'Stopped' } };
    },
    log: async (_repo, line) => { lines.push(line); },
    terminals: async () => options.unseen ? undefined : { on: (_host, id) => Boolean(options.attached?.includes(id)), list: options.list ?? false },
    now: () => options.now ?? Date.now(),
  });
  return { stops, stopped, lines, looks: () => looks };
}

test('stops the issue\'s agent when its pull request merges', async () => {
  const { stops, stopped, lines, looks } = setup([row()]);
  await stops.scan([repo], [row()]);
  assert.deepEqual(stopped, ['claude:one']);
  assert.deepEqual(lines, [{ kind: 'agent-stop', via: 'pr-closed', branch: 'issue/12-map', pr: 30, issue: 12, host: 'claude', merged: true }]);
  // One attempt per session and pull request.
  await stops.scan([repo], [row()]);
  assert.deepEqual([stopped.length, looks()], [1, 1]);
});

test('stops the issue\'s agent when its pull request closes without a merge', async () => {
  const codex = row({ host: 'codex', id: 'two', name: 'atlas-12', closedPr: { number: 31, merged: false, branch: 'issue/12-map' } });
  const { stops, stopped, lines } = setup([codex]);
  await stops.scan([repo], [codex]);
  assert.deepEqual(stopped, ['codex:two']);
  assert.equal(lines[0].merged, false);
});

test('does not stop a session that is open in a terminal or the dashboard did not start', async () => {
  const sessions = [row({ id: 'a', host: 'codex', terminal: true }), row({ id: 'b', limited: true, host: 'codex' }),
    row({ id: 'c', name: 'something else' }), row({ id: 'd' }), row({ id: 'e', actions: ['terminal'] }),
    row({ id: 'f', phase: 'done', closedPr: undefined }), row({ id: 'g', host: 'codex', title: 'Tidy up' })];
  const { stops, stopped, lines } = setup(sessions, { attached: ['a', 'd'] });
  await stops.scan([repo], sessions);
  assert.deepEqual([stopped, lines], [[], []]);
});

test('waits while the agent has subagents or commands running, also when it asks something', async () => {
  const item = { id: 'a1', kind: 'subagent' as const, description: 'secret words', startedAt: 1, state: 'running' as 'running' | 'finished' };
  const asking = row({ state: 'waiting', work: [item] });
  const busy = row({ id: 'two', state: 'waiting', waits: { state: 'waking', since: 1 } });
  const inTurn = row({ id: 'three', host: 'codex', state: 'waiting', works: true });
  const { stops, stopped, lines } = setup([asking, busy, inTurn]);
  await stops.scan([repo], [asking, busy, inTurn]);
  assert.deepEqual(stopped, []);
  item.state = 'finished';
  await stops.scan([repo], [asking, busy, inTurn]);
  assert.deepEqual(stopped, ['claude:one']);
  assert.doesNotMatch(JSON.stringify(lines), /secret/);
});

test('a failed stop is logged once and not tried again; a stale Claude read waits', async () => {
  const sessions = [row()];
  const stale = setup(sessions, { read: false });
  await stale.stops.scan([repo], sessions);
  assert.deepEqual(stale.stopped, []);
  const failing = setup(sessions, { failure: 502 });
  await failing.stops.scan([repo], sessions);
  await failing.stops.scan([repo], sessions);
  assert.deepEqual([failing.stopped.length, failing.lines.length, failing.lines[0].error], [1, 1, 'Claude did not stop: no answer']);
});

test('waits for the turn to end, and stops a session that was ineligible for a moment', async () => {
  const working = row({ id: 'w', state: 'working' });
  const { stops, stopped } = setup([working, row({ id: 'x', limited: true, host: 'codex' })]);
  await stops.scan([repo], [working]);
  assert.deepEqual(stopped, []);
  const finished = [row({ id: 'w' }), row({ id: 'x', host: 'codex', limited: true })];
  const later = setup(finished);
  await later.stops.scan([repo], finished);
  assert.deepEqual(later.stopped, ['claude:w']);
  // The limited one becomes eligible and is stopped on a later scan.
  finished[1].limited = false;
  await later.stops.scan([repo], finished);
  assert.deepEqual(later.stopped, ['claude:w', 'codex:x']);
});

test('a busy or changed session is decided again on the next scan', async () => {
  const sessions = [row()];
  let status = 409;
  const lines: unknown[] = [];
  const stops = new AgentStops({ look: async () => ({ read: true, sessions }), log: async (_repo, line) => { lines.push(line); },
    act: async () => ({ status, body: { message: 'Still busy with that agent' } }), terminals: async () => ({ on: () => false, list: false }) });
  await stops.scan([repo], sessions);
  assert.deepEqual(lines, []);
  status = 200;
  await stops.scan([repo], sessions);
  assert.equal(lines.length, 1);
});

test('waits until Claude Code told whether the agent needs the owner', async () => {
  let time = 10_000;
  let current = row({ at: 9900 });
  const stopped: string[] = [];
  const stops = new AgentStops({ look: async () => ({ read: true, sessions: [current] }), log: async () => {}, terminals: async () => ({ on: () => false, list: false }), now: () => time,
    act: async (_host, id, ready) => { if (!await ready()) return { status: 409, body: { message: '' } }; stopped.push(id); return { status: 200, body: { message: 'Stopped' } }; } });
  await stops.scan([repo], [current]);
  assert.deepEqual(stopped, []);
  // The scan had an older answer than the look, which says that it needs the owner.
  time = 16_000;
  const before = current;
  current = row({ at: 9900, phase: 'blocked', group: 'needs-input', closedPr: undefined });
  await stops.scan([repo], [before]);
  assert.deepEqual(stopped, []);
  current = before;
  await stops.scan([repo], [current]);
  assert.deepEqual(stopped, ['one']);
});

test('a closed terminal no longer holds the agent, and one that is open is looked at again after a minute', async () => {
  const options = { attached: ['one'], now: 100_000 };
  const { stops, stopped, looks } = setup([row({ terminal: true })], options);
  await stops.scan([repo], [row()]);
  options.attached = [];
  await stops.scan([repo], [row()]);
  assert.deepEqual([stopped, looks()], [[], 1]);
  options.now += 60_000;
  await stops.scan([repo], [row()]);
  assert.deepEqual([stopped, looks()], [['claude:one'], 2]);
});

const over = (more: Partial<Session> = {}): Session => ({ host: 'claude', id: 'one', state: 'finished', group: 'review', last: 'finished', at: 1000, repo: 'atlas',
  name: 'atlas: Look something up', title: 'Look something up', phase: 'idle', complete: true, waits: { state: 'none', since: 1000 }, replies: true,
  message: 'It is in section 3.', limited: false, actions: ['terminal', 'stop'], ...more });
const late = { now: 1000 + COMPLETE };

test('stops a complete agent that left nothing for the owner, five minutes after its turn', async () => {
  const early = setup([over()], { now: late.now - 1 });
  await early.stops.scan([repo], [over()]);
  assert.deepEqual([early.stopped, early.looks()], [[], 0]);
  const { stops, stopped, lines } = setup([over()], late);
  await stops.scan([repo], [over()]);
  await stops.scan([repo], [over()]);
  assert.deepEqual(stopped, ['claude:one']);
  // The prompt's words stay out of the file.
  assert.deepEqual(lines, [{ kind: 'agent-stop', via: 'complete', host: 'claude' }]);
});

test('also stops one whose issue is over, on both hosts', async () => {
  const sessions = [over({ issue: 12, phase: 'done', group: 'completed', replies: undefined }), over({ id: 'two', issue: 12, phase: 'pr-closed', group: 'completed' }),
    over({ id: 'three', host: 'codex', issue: 12, phase: 'done', group: 'completed', complete: undefined })];
  const { stops, stopped, lines } = setup(sessions, late);
  await stops.scan([repo], sessions);
  assert.deepEqual(stopped, ['claude:one', 'claude:two', 'codex:three']);
  assert.equal(lines[0].issue, 12);
});

test('leaves an agent alone while anything is left or in doubt', async () => {
  const running = { id: 'b', kind: 'command' as const, state: 'running' as const };
  const cases: Partial<Session>[] = [
    { complete: undefined }, { message: undefined }, { message: 'Shall I go on?' }, { state: 'working' }, { state: 'waiting' }, { state: 'ended' },
    { phase: 'blocked' }, { phase: 'mockups' }, { phase: 'stalled' }, { phase: 'plan-review' }, { phase: 'pr-open' }, { phase: 'unknown' }, { blank: true },
    { pr: 3, phase: 'done' }, { issue: 12 }, { limited: true }, { actions: ['terminal'] }, { waits: undefined }, { waits: { state: 'unknown', since: 1 } },
    { waits: { state: 'none', since: 1, scheduled: true } }, { waits: { state: 'running', since: 1 } }, { work: [running] }, { host: 'codex' }, { repo: 'elsewhere' },
    { branch: 'fix-map' }, { issue: 7, phase: 'done' }, { issue: 7, phase: 'pr-closed' },
    { asks: [{ id: 'q', at: 1, kind: 'permission', tool: 'Bash', text: 'ls' }] },
  ];
  // One session's branch has a pull request, and the issue of others goes on after theirs.
  const busy = { ...repo, issues: [{ number: 7 }], prs: [{ number: 5, branch: 'fix-map', fork: false }] } as unknown as RepoSnapshot;
  for (const more of cases) {
    const { stops, stopped } = setup([over(more)], late);
    await stops.scan([busy], [over(more)]);
    assert.deepEqual(stopped, [], JSON.stringify(more));
  }
  for (const missing of [{ prs: undefined }, { issues: undefined }, { stale: true }, { fetchedAt: 999 }, { fetchedAt: undefined }]) {
    const { stops, stopped } = setup([over({ issue: 12, phase: 'done' })], late);
    await stops.scan([{ ...repo, ...missing }], [over({ issue: 12, phase: 'done' })]);
    assert.deepEqual(stopped, []);
  }
  for (const options of [{ attached: ['one'] }, { list: true }, { unseen: true }, { read: false }]) {
    const { stops, stopped } = setup([over()], { ...late, ...options });
    await stops.scan([repo], [over()]);
    assert.deepEqual(stopped, [], JSON.stringify(options));
  }
  // It went on since the scan.
  const { stops, stopped } = setup([over({ state: 'working' })], late);
  await stops.scan([repo], [over()]);
  assert.deepEqual(stopped, []);
});

test('each stop reads everything again, as the owner can have gone on meanwhile', async () => {
  const sessions = [over(), over({ id: 'two' }), over({ id: 'three' })];
  const options = { ...late, attached: [] as string[], during: () => { sessions[1] = over({ id: 'two', state: 'working' }); options.attached.push('three'); } };
  const { stops, stopped, lines, looks } = setup(sessions, options);
  await stops.scan([repo], [...sessions]);
  assert.deepEqual([stopped, lines.length, looks()], [['claude:one'], 1, 3]);
});

test('one look is enough while nothing can be told or the list of agents is open', async () => {
  for (const held of [{ list: true }, { unseen: true }]) {
    const sessions = [over(), over({ id: 'two' }), over({ id: 'three' })];
    const { stops, stopped, looks } = setup(sessions, { ...late, ...held });
    await stops.scan([repo], sessions);
    await stops.scan([repo], sessions);
    assert.deepEqual([stopped, looks()], [[], 1]);
  }
});

test('a question near the end counts, a question mark in an address does not', () => {
  for (const text of ['Shall I?', 'Which one?\n\n1. Red\n2. Blue', `Which one?\n\n1. ${'Red. '.repeat(200)}`, '**Want me to merge it?**', 'She asked "why?" and left.']) assert.equal(asksOwner(text), true, text);
  for (const text of ['Done.', 'See https://example.com/?q=1 for more.', 'Why? ' + 'x'.repeat(2100)]) assert.equal(asksOwner(text), false, text);
});
