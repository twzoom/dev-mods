import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextFor, reviewIssue, reviewText } from '../review.ts';
import type { RepoSnapshot, Session } from '../types.ts';

const session = (more: Partial<Session>): Session => ({ host: 'claude', id: 'one', state: 'finished', group: 'review', last: 'finished', at: 5,
  repo: 'garden', issue: 6, limited: false, ...more });
const kind = (...sessions: Partial<Session>[]) => nextFor(sessions.map(session), 'garden', 6).kind;

test('what Resume does for each agent', () => {
  for (const host of ['claude', 'codex'] as const) {
    assert.equal(kind({ host, state: 'working', group: 'working' }), 'wait');
    assert.equal(kind({ host, phase: 'code-review', group: 'working' }), 'wait');
    assert.equal(kind({ host, state: 'waiting', group: 'needs-input' }), 'wait');
    assert.equal(kind({ host, phase: 'pr-open', replies: true }), 'reply');
    assert.equal(kind({ host, state: 'ended', group: 'completed', replies: true }), 'reply');
    assert.equal(kind({ host, phase: 'pr-open', replies: true, terminal: true }), 'reply');
    assert.equal(kind({ host, phase: 'pr-open' }), 'away');
    assert.deepEqual(nextFor([session({ host, state: 'ended', group: 'completed' })], 'garden', 6), { kind: 'start', host });
  }
  // Going on with a blocked one would end what it still runs.
  assert.equal(kind({ phase: 'blocked', group: 'needs-input', replies: true }), 'reply');
  assert.equal(kind({ phase: 'blocked', group: 'needs-input', replies: true, state: 'working' }), 'wait');
  assert.equal(kind({ replies: true }, { id: 'two', replies: true }), 'away');
  assert.equal(kind({ state: 'ended', group: 'completed', at: 9 }, { id: 'two', replies: true }), 'reply');
  // Codex sessions from elsewhere tell too little to count.
  assert.deepEqual(nextFor([session({ host: 'codex', limited: true })], 'garden', 6), { kind: 'start', host: undefined });
  assert.equal(kind({ issue: 7, replies: true }), 'start');
  assert.equal(kind({ repo: 'atlas', replies: true }), 'start');
});

test('a review belongs to the open issue of its pull request', () => {
  const repo = { folder: 'garden', prs: [{ number: 8, closes: [], fork: false, branch: 'issue/6-watering' }, { number: 9, closes: [], fork: false, branch: 'topic' }],
    issues: [{ number: 6, url: 'https://github.com/example/garden/issues/6' }] } as unknown as RepoSnapshot;
  assert.equal(reviewIssue(repo, 8), 6);
  assert.equal(reviewIssue(repo, 9), undefined);
  assert.equal(reviewIssue(repo, 9, [session({ pr: 9 })]), 6);
  assert.equal(reviewIssue(repo, 9, [session({ pr: 9, issue: 60 })]), undefined);
  assert.equal(reviewIssue(repo, 10), undefined);
});

test('a start gets one short line, also with a long address', () => {
  const url = `https://git.${'long.'.repeat(40)}example.test/example/garden/pull/8#pullrequestreview-77`;
  assert.equal(reviewText(8, [{ id: 77, url: 'https://x.test/r' }], false),
    'I reviewed PR #8: https://x.test/r\nRead its summary and all of its line comments, change what they ask for and update the PR.');
  for (const reviews of [[{ id: 77, url }], [{ id: 77, url }, { id: 78, url }]]) {
    const line = reviewText(8, reviews, true);
    assert.ok(line.length <= 300 && !line.includes('\n') && line.includes('review 77'), line);
  }
  assert.match(reviewText(8, [{ id: 77, url: 'https://x.test/r' }, { id: 78, url: '' }], true), /^I posted 2 reviews on PR #8, the first one is https:\/\/x\.test\/r /);
});
