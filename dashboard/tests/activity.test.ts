import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Activity } from '../server/activity.ts';
import type { ActivityLine } from '../types.ts';

const repo = { folder: 'r', host: 'github.com', owner: 'O', name: 'R.js' };
const line = (at: number, more: Partial<ActivityLine> = {}): ActivityLine =>
  ({ v: 1, at, kind: 'update', via: 'worktree', branch: 'b', pr: 1, ...more });

test('the stop of a complete agent has no pull request', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-activity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stop: ActivityLine = { v: 1, at: 1, kind: 'agent-stop', via: 'complete', host: 'claude' };
  await new Activity(directory).add(repo, stop);
  const again = new Activity(directory);
  await again.load(repo);
  assert.deepEqual(again.recent(repo), [stop]);
});

test('keeps one log per repo', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-activity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'activity', 'github.com', 'o', 'r.js.jsonl');
  const first = new Activity(directory);
  await first.load(repo);
  assert.deepEqual(first.recent(repo), []);
  await Promise.all([first.add(repo, line(1)), first.add(repo, line(2, { kind: 'stopped', via: 'merge-ready', error: 'x' }))]);
  assert.deepEqual((await readFile(file, 'utf8')).trim().split('\n').map(text => JSON.parse(text).at), [1, 2]);
  // Broken lines are skipped and half a line from a crash does not swallow the next one.
  await appendFile(file, '{"v":2,"at":3}\nnot json\n{"v":1,"at"');
  const second = new Activity(directory);
  await second.load(repo);
  assert.deepEqual(second.recent(repo).map(item => item.at), [2, 1]);
  assert.equal(second.stopped(repo)?.error, 'x');
  await second.add(repo, line(4, { kind: 'merge', via: 'button' }));
  assert.equal(second.stopped(repo)?.at, 2);
  await second.add(repo, line(5, { kind: 'merge', via: 'merge-ready' }));
  assert.equal(second.stopped(repo), undefined);
  const third = new Activity(directory);
  await third.load(repo);
  assert.deepEqual(third.recent(repo).map(item => item.at), [5, 4, 2, 1]);
  for (let at = 6; at < 20; at++) await third.add(repo, line(at));
  assert.deepEqual(third.recent(repo).map(item => item.at), [19, 18, 17, 16, 15, 14, 13, 12, 11, 10]);
  // A name that is no plain folder name writes nothing.
  const odd = { ...repo, owner: '..' };
  await third.add(odd, line(1));
  assert.equal(third.recent(odd).length, 1);
  await assert.rejects(readFile(join(directory, 'activity', 'r.js.jsonl')));
});

test('a hold is logged once per reason and commit', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-activity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const held = (at: number, head = 'a', error = 'its agent is working') => line(at, { kind: 'held', via: 'update', head, error });
  const first = new Activity(directory);
  await Promise.all([first.once(repo, held(1)), first.once(repo, held(2)), first.once(repo, held(3, 'a', 'conflicts')),
    first.once(repo, held(4, 'b'))]);
  const second = new Activity(directory);
  await second.once(repo, held(5));
  assert.deepEqual(second.recent(repo).map(item => item.at), [4, 3, 1]);
});
