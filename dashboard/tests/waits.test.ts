import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GRACE, hasWork, QUIET, waitOf, type WaitInput } from '../waits.ts';
import type { Launch } from '../types.ts';

const END = 1_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const launch = (id: string, more: Partial<Launch> = {}): Launch =>
  ({ id, toolUseId: `call-${id}`, kind: 'subagent', type: 'py-flow:reviewer', description: `Look at ${id}`, startedAt: END - 5 * MINUTE, ...more });
const task = (id: string, type = 'subagent') => ({ id, type });
const after = (more: Partial<WaitInput> = {}) => waitOf({ now: END + 10_000, turnAt: END - 10 * MINUTE, endedAt: END, launches: [],
  snapshot: { at: END, tasks: [], crons: 0 }, ...more });
const read = (status: 'busy' | 'idle' | 'gone', readAt = END + 5000) => ({ process: { status, readAt } });

test('names the oldest of several and counts the others', () => {
  const launches = [launch('b', { startedAt: END - MINUTE }), launch('a'), launch('sh', { kind: 'command', type: undefined, startedAt: END - 2 * MINUTE })];
  const snapshot = { at: END, tasks: [task('a'), task('b'), task('sh', 'shell')], crons: 0 };
  for (const more of [{}, read('busy')]) {
    const { waits, work } = after({ launches, snapshot, ...more });
    assert.deepEqual([waits?.state, waits?.on?.id, waits?.more, waits?.since], ['running', 'a', 2, END - 5 * MINUTE]);
    assert.deepEqual(work.map(item => [item.id, item.state]), [['a', 'running'], ['sh', 'running'], ['b', 'running']]);
  }
  // An older hook does not name them, and the transcript is enough.
  assert.equal(after({ launches, snapshot: { at: END } }).waits?.on?.id, 'a');
});

test('a busy agent is never idle, even when nothing names what runs', () => {
  for (const more of [{}, { launches: undefined }, { snapshot: { at: END } }, { launches: [launch('a', { endedAt: END + 1, result: 'finished' as const })] }]) {
    const { waits } = after({ now: END + 9 * MINUTE, ...more, ...read('busy') });
    assert.deepEqual(waits, { state: 'running', since: END });
  }
});

test('nothing in flight is idle since the end of the turn', () => {
  assert.deepEqual(after().waits, { state: 'none', since: END });
  // It ended during the turn, so the agent knew.
  const done = after({ now: END + 9 * MINUTE, launches: [launch('a', { endedAt: END - 10, result: 'finished' })], ...read('idle') });
  assert.deepEqual([done.waits?.state, done.work.map(item => item.state)], ['none', ['finished']]);
  assert.deepEqual(after({ snapshot: { at: END, tasks: [], crons: 1 } }).waits, { state: 'none', since: END, scheduled: true });
});

test('stalls after the grace period, for every way work can end', () => {
  const snapshot = { at: END, tasks: [task('a')], crons: 0 };
  for (const result of ['finished', 'failed', 'stopped', 'unknown'] as const) {
    const ended = END + 3 * MINUTE;
    const input = { launches: [launch('a', { endedAt: ended, result })], snapshot, ...read('idle', ended + 1) };
    const { waits } = after({ ...input, now: ended + GRACE - 1 });
    assert.deepEqual([waits?.state, waits?.since], ['waking', ended]);
    const lost = after({ ...input, now: ended + GRACE });
    assert.deepEqual([lost.waits?.state, lost.waits?.on?.state, lost.waits?.since, lost.work.length], ['stalled', result, ended, 1]);
  }
  // It vanished without a word: only the idle agent shows it.
  const gone = after({ launches: [launch('a')], snapshot, now: END + GRACE, ...read('idle') });
  assert.deepEqual([gone.waits?.state, gone.waits?.on?.state, gone.waits?.on?.endedAt], ['stalled', 'stopped', undefined]);
  // Nothing followed because the owner interrupted it.
  assert.equal(after({ launches: [launch('a')], snapshot, now: END + GRACE, interrupted: true, ...read('idle') }).waits?.state, 'none');
});

test('does not stall while anything else runs or a wake-up is scheduled', () => {
  const launches = [launch('a', { endedAt: END + 1, result: 'finished' }), launch('b')];
  const snapshot = { at: END, tasks: [task('a'), task('b')], crons: 0 };
  const now = END + 9 * MINUTE;
  assert.deepEqual([after({ launches, snapshot, now }).waits?.state, after({ launches, snapshot, now }).waits?.on?.id], ['running', 'b']);
  assert.equal(after({ launches: launches.slice(0, 1), snapshot: { at: END, tasks: [task('a')], crons: 1 }, now }).waits?.state, 'none');
});

test('lists this turn and what still runs', () => {
  const launches = [
    launch('old', { startedAt: END - 60 * MINUTE, endedAt: END - 50 * MINUTE, result: 'finished' }), launch('still', { startedAt: END - 40 * MINUTE }),
    launch('new', { endedAt: END - MINUTE, result: 'failed' }), launch('sh', { kind: 'command', endedAt: END - MINUTE, result: 'finished' })];
  const { work } = after({ launches, snapshot: { at: END, tasks: [task('still')], crons: 0 } });
  assert.deepEqual(work.map(item => [item.id, item.state]), [['still', 'running'], ['new', 'failed']]);
  // In a turn it is the same list, and there is nothing to wait for.
  const during = waitOf({ now: END, turnAt: END - 10 * MINUTE, launches });
  assert.deepEqual([during.waits, during.work.map(item => item.id)], [undefined, ['still', 'new']]);
  assert.equal(hasWork(during), true);
});

test('a quiet subagent is marked, not ended', () => {
  const quiet = (activeAt: number) => after({ now: END + QUIET, launches: [launch('a', { activeAt })], snapshot: { at: END, tasks: [task('a')], crons: 0 } });
  assert.deepEqual([quiet(END - 1).work[0].state, quiet(END - 1).work[0].quietSince, quiet(END - 1).waits?.state], ['running', END - 1, 'running']);
  assert.equal(quiet(END).work[0].quietSince, undefined);
});

test('says when it can\'t tell', () => {
  assert.equal(after({ launches: undefined }).waits?.state, 'unknown');
  assert.equal(after({ launches: undefined, ...read('idle') }).waits?.state, 'unknown');
  assert.equal(after({ snapshot: undefined }).waits?.state, 'unknown');
  assert.equal(after({ snapshot: undefined, ...read('idle') }).waits?.state, 'none');
  assert.equal(after({ snapshot: undefined, complete: true }).waits?.state, 'none');
  // The host named it, so it is known without its transcript too.
  const { waits } = after({ launches: undefined, snapshot: { at: END, tasks: [task('x', 'shell')], crons: 0 } });
  assert.deepEqual([waits?.state, waits?.on?.kind, waits?.on?.startedAt], ['running', 'command', undefined]);
});

test('what an earlier process launched is over', () => {
  const { work, waits } = after({ launches: [launch('a')], snapshot: undefined, bornAt: END - MINUTE, ...read('idle') });
  assert.deepEqual([work[0].state, waits?.state], ['stopped', 'none']);
  // It runs again under the same ID, as the new process said.
  assert.equal(after({ launches: [launch('a')], snapshot: { at: END, tasks: [task('a')] }, bornAt: END - MINUTE }).waits?.state, 'running');
});

test('work of a kind the transcript does not launch ends too', () => {
  const snapshot = { at: END, tasks: [task('w1', 'workflow')], crons: 0 };
  const now = END + 600 * MINUTE;
  assert.equal(after({ snapshot, now, ...read('idle') }).waits?.state, 'running');
  const end = { ...launch('w1'), kind: 'other' as const, type: undefined, description: undefined, startedAt: END + 9, endedAt: END + 9, result: 'finished' as const, endOnly: true as const };
  const told = after({ snapshot, now, launches: [end], ...read('idle') }).waits;
  assert.deepEqual([told?.state, told?.since, told?.on?.type, told?.on?.state, told?.on?.startedAt], ['stalled', END + 9, 'workflow', 'finished', undefined]);
  // Its process was lost and restarted.
  const lost = after({ snapshot, now, bornAt: END + 20, ...read('idle') }).waits;
  assert.deepEqual([lost?.state, lost?.since, lost?.on?.state], ['stalled', END + 20, 'stopped']);
});

test('what the host no longer named stays over in the next turn', () => {
  const during = waitOf({ now: END + MINUTE, turnAt: END + 1000, launches: [launch('a'), launch('b', { startedAt: END + 2000 })], snapshot: { at: END, tasks: [], crons: 0 } });
  assert.deepEqual(during.work.map(item => [item.id, item.state]), [['b', 'running']]);
  assert.equal(hasWork(waitOf({ now: END + MINUTE, turnAt: END + 1000, launches: [launch('a')], snapshot: { at: END, tasks: [], crons: 0 } })), false);
});

test('without a time of the end the grace period starts when the agent went idle', () => {
  const idleAt = END + 20 * MINUTE;
  const input = { launches: undefined, snapshot: { at: END, tasks: [task('x', 'shell')], crons: 0 },
    process: { status: 'idle' as const, readAt: idleAt + 1000, since: idleAt } };
  const { waits } = after({ ...input, now: idleAt + 1000 });
  assert.deepEqual([waits?.state, waits?.since], ['waking', idleAt]);
  assert.equal(after({ ...input, now: idleAt + GRACE }).waits?.state, 'stalled');
  // Nothing can wake it any more, so its state does not go back.
  assert.equal(after({ ...input, process: { status: 'gone', readAt: idleAt + HOUR, since: idleAt + HOUR }, now: idleAt + HOUR }).waits?.state, 'stalled');
});

test('later signs of life win over an older idle read', () => {
  const snapshot = { at: END, tasks: [task('a')], crons: 0 };
  const state = (activeAt: number) => after({ launches: [launch('a', { activeAt })], snapshot, now: END + 2 * MINUTE, ...read('idle') }).waits?.state;
  assert.deepEqual([state(END + 6000), state(END + 4000)], ['running', 'stalled']);
  // Going idle says nothing about other kinds, such as a monitor.
  assert.equal(after({ launches: [launch('a', { kind: 'other' })], snapshot, ...read('idle') }).waits?.state, 'running');
  assert.equal(after({ launches: [launch('a', { kind: 'other' })], snapshot, now: END + GRACE, ...read('gone') }).waits?.state, 'stalled');
});
