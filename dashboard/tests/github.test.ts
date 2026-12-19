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
      : endpoint.includes('/issues?') ? [{ number: endpoint.endsWith('page=1') ? 1 : 2, title: 'Example',
        html_url: 'https://github.com/example/repo/issues/1', created_at: '', updated_at: '', labels: [], assignees: [] }]
        : { data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } } };
    const cached = args.some(a => a === 'If-None-Match: "test"');
    const remaining = r.host === 'github.com' ? 190 : 900;
    const link = !cached && endpoint.endsWith('page=1') ? 'Link: <https://api.github.com/repos/example/repo/issues?page=2>; rel="next"\r\n' : '';
    const stdout = `HTTP/2 ${cached ? '304 Not Modified' : '200 OK'}\r\nETag: "test"\r\nX-RateLimit-Remaining: ${remaining}\r\nX-RateLimit-Limit: 1000\r\nX-RateLimit-Reset: 10000\r\n${link}\r\n${cached ? '' : JSON.stringify(response)}`;
    return { stdout, stderr: '', exitCode: cached ? 1 : 0 };
  }, () => 0);
  const first = await github.snapshot(repo);
  assert.equal(first.issues.length, 2);
  assert.deepEqual(await github.snapshot(repo), first);
  assert.equal(calls.filter(args => args.includes('If-None-Match: "test"')).length, 3);
  await github.snapshot({ ...repo, host: 'example.test' });
  assert.equal(github.fraction('github.com'), .19);
  assert.equal(github.fraction('example.test'), .9);
});

test('invalid or truncated response does not become a cached snapshot', async () => {
  for (const [body, truncated] of [[{ workflow_runs: [{ id: 1 }] }, false], [{ workflow_runs: [] }, true]] as const) {
    const github = new GitHub(() => async () => ({ stdout: `HTTP/2 200 OK\r\nETag: test\r\n\r\n${JSON.stringify(body)}`,
      stderr: '', exitCode: 0, isStdoutTruncated: truncated }));
    await assert.rejects(github.snapshot(repo));
  }
});

test('cancelled snapshots never dispatch another page', async () => {
  let active = true;
  let calls = 0;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const github = new GitHub(() => async () => {
    calls++;
    await blocked;
    return { stdout: 'HTTP/2 200 OK\r\n\r\n{"workflow_runs":[]}', stderr: '', exitCode: 0 };
  });
  const pending = github.snapshot(repo, () => active);
  await new Promise(resolve => setImmediate(resolve));
  active = false;
  release();
  await assert.rejects(pending);
  assert.equal(calls, 1);
});

test('snapshot carries the default branch', async () => {
  const github = new GitHub(() => async args => {
    const endpoint = args[5];
    const body = endpoint.includes('actions/runs') ? { workflow_runs: [] } : endpoint.includes('/issues?') ? []
      : { data: { repository: { defaultBranchRef: { name: 'trunk' },
        pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } } };
    return { stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(body)}`, stderr: '', exitCode: 0 };
  });
  assert.equal((await github.snapshot(repo)).defaultBranch, 'trunk');
});
