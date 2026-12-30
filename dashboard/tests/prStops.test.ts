import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrStops } from '../server/prStops.ts';
import type { ActivityLine, RepoSnapshot, Session } from '../types.ts';

const repo = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' } as RepoSnapshot;
const row = (more: Partial<Session> = {}): Session => ({ host: 'claude', id: 'one', state: 'finished', group: 'completed', last: 'finished',
  at: 1, repo: 'atlas', issue: 12, name: 'atlas-12', phase: 'pr-closed', closedPr: { number: 30, merged: true, branch: 'issue/12-map' },
  limited: false, actions: ['terminal', 'stop'], ...more });

function setup(sessions: Session[], options: { read?: boolean; failure?: number; attached?: string[] } = {}) {
  const stopped: string[] = [];
  const lines: Omit<ActivityLine, 'v' | 'at'>[] = [];
  let looks = 0;
  const stops = new PrStops({
    look: async () => { looks++; return { read: options.read ?? true, sessions }; },
    act: async (host, id) => {
      stopped.push(`${host}:${id}`);
      return options.failure ? { status: options.failure, body: { message: 'Claude did not stop: no answer' } } : { status: 200, body: { message: 'Stopped' } };
    },
    log: async (_repo, line) => { lines.push(line); },
    inTerminal: (host, id) => host === 'claude' && Boolean(options.attached?.includes(id)),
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

test('does not stop a session a terminal took over or the dashboard did not start', async () => {
  const sessions = [row({ id: 'a', terminal: true }), row({ id: 'b', limited: true, host: 'codex' }),
    row({ id: 'c', name: 'something else' }), row({ id: 'd' }), row({ id: 'e', actions: ['terminal'] }),
    row({ id: 'f', phase: 'done', closedPr: undefined }), row({ id: 'g', host: 'codex', title: 'Tidy up' })];
  const { stops, stopped, lines } = setup(sessions, { attached: ['d'] });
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
  const stops = new PrStops({ look: async () => ({ read: true, sessions }), log: async (_repo, line) => { lines.push(line); },
    act: async () => ({ status, body: { message: 'Still busy with that agent' } }), inTerminal: () => false });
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
  const stops = new PrStops({ look: async () => ({ read: true, sessions: [current] }), log: async () => {}, inTerminal: () => false, now: () => time,
    act: async (_host, id) => { stopped.push(id); return { status: 200, body: { message: 'Stopped' } }; } });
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
