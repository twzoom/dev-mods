import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finishedTasks } from '../server/finished.ts';
import { GitHub } from '../server/github.ts';

const at = (hour: number) => `2026-01-01T0${hour}:00:00Z`;
const issue = (number: number, hour: number, more: object = {}) => ({ number, title: `Issue ${number}`, html_url: `i${number}`,
  closed_at: at(hour), state_reason: 'completed', ...more });
const pull = (number: number, hour: number, more: object = {}) => ({ number, title: `Pull ${number}`, html_url: `p${number}`, body: null,
  closed_at: at(hour), state_reason: null, pull_request: { merged_at: at(hour) }, ...more });
const numbers = (rows: ReturnType<typeof issue>[]) => finishedTasks(rows, 'example/repo').map(task => task.number);

test('the last three finished tasks, by when they were closed or merged', () => {
  // The list is by update: a late comment put 1 first.
  assert.deepEqual(numbers([issue(1, 1), issue(4, 4), pull(3, 3), issue(2, 2)]), [4, 3, 2]);
  assert.deepEqual(finishedTasks([issue(4, 4), pull(3, 3)], 'example/repo'), [
    { number: 4, title: 'Issue 4', url: 'i4', at: Date.parse(at(4)) },
    { number: 3, title: 'Pull 3', url: 'p3', at: Date.parse(at(3)), pr: true }]);
});

test('what was not done is left out', () => {
  assert.deepEqual(numbers([issue(1, 1, { state_reason: 'not_planned' }), issue(2, 2, { state_reason: 'duplicate' }),
    pull(3, 3, { pull_request: { merged_at: null } }), issue(4, 4, { state_reason: null })]), [4]);
});

test('an issue and its pull request are one task', () => {
  for (const more of [{ body: 'Closes #1' }, { body: 'It is done.\n\nfixes: #1.' }, { body: 'Resolved Example/Repo#1' },
    { body: 'close https://github.com/example/repo/issues/1' }, { title: '#1: FEATURE: Example' }]) {
    assert.deepEqual(numbers([issue(1, 1), pull(2, 2, more)]), [1], JSON.stringify(more));
  }
  for (const more of [{ body: 'See #1' }, { body: 'Closes other/repo#1' }, { body: 'Closes #11' }, { title: 'Follow-up to #1' }]) {
    assert.deepEqual(numbers([issue(1, 1), pull(2, 2, more)]), [2, 1], JSON.stringify(more));
  }
  // Work on an issue that was then dropped is still a merged pull request.
  assert.deepEqual(numbers([issue(1, 1, { state_reason: 'not_planned' }), pull(2, 2, { body: 'Closes #1' })]), [2]);
});

test('one conditional read', async () => {
  const calls: string[][] = [];
  const row = { ...issue(1, 1), created_at: at(0), updated_at: at(1), labels: [], assignees: [] };
  const github = new GitHub(() => async args => {
    calls.push(args);
    return { stdout: calls.length === 1 ? `HTTP/2 200 OK\r\nETag: "a"\r\n\r\n${JSON.stringify([row])}` : 'HTTP/2 304 Not Modified\r\n\r\n', stderr: '', exitCode: 0 };
  });
  const repo = { folder: 'repo', host: 'github.com', owner: 'example', name: 'repo' };
  for (let i = 0; i < 2; i++) assert.deepEqual((await github.finished(repo, () => true)).map(task => task.number), [1]);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].some(arg => arg.includes('If-None-Match')));
});
