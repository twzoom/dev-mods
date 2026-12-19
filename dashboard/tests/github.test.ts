import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHub } from '../server/github.ts';

const repo = { folder: 'repo', host: 'github.com', owner: 'example', name: 'repo' };
test('conditional results retain data and update independent host budgets', async () => {
  const calls: string[][] = [];
  const github = new GitHub(r => async args => {
    calls.push(args);
    const endpoint = args[5];
    const response = endpoint.includes('actions/runs') ? { workflow_runs: [] }
      : endpoint.includes('/issues?') ? [{ number: 1, title: 'Example' }]
        : { data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } } };
    const cached = args.some(a => a === 'If-None-Match: "test"');
    const remaining = r.host === 'github.com' ? 190 : 900;
    const stdout = `HTTP/2 ${cached ? '304 Not Modified' : '200 OK'}\r\nETag: "test"\r\nX-RateLimit-Remaining: ${remaining}\r\nX-RateLimit-Limit: 1000\r\nX-RateLimit-Reset: 10000\r\n\r\n${cached ? '' : JSON.stringify(response)}`;
    return { stdout, stderr: '', exitCode: cached ? 1 : 0 };
  }, () => 0);
  const first = await github.snapshot(repo);
  assert.equal(first.issues.length, 1);
  assert.deepEqual(await github.snapshot(repo), first);
  assert.equal(calls.filter(args => args.includes('If-None-Match: "test"')).length, 2);
  await github.snapshot({ ...repo, host: 'example.test' });
  assert.equal(github.fraction('github.com'), .19);
  assert.equal(github.fraction('example.test'), .9);
});
