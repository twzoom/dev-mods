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
      : endpoint.includes('/issues?') ? [{ number: endpoint.endsWith('page=1') ? 1 : 2, title: 'Example', body: 'See a.txt',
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
  assert.equal(first.issueBodies.get(2), 'See a.txt');
  assert.ok(!('body' in first.issues[0]));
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

test('primary and secondary limits pause queued reads only on the affected host', async () => {
  for (const [status, headers] of [[403, 'X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 61'],
    [429, 'X-RateLimit-Remaining: 42\r\nRetry-After: 60']] as const) {
    let now = 1000;
    let calls = 0;
    const github = new GitHub(r => async () => {
      calls++;
      const limited = r.host === repo.host && now < 61000;
      return { stdout: limited ? `HTTP/2 ${status} Limit\r\n${headers}\r\n\r\n{}`
        : 'HTTP/2 200 OK\r\n\r\n[]', stderr: '', exitCode: limited ? 1 : 0 };
    }, () => now);
    await Promise.all([assert.rejects(github.modelComments(repo, 1)), assert.rejects(github.modelComments(repo, 2))]);
    assert.equal(calls, 1);
    assert.equal(github.pausedUntil(repo.host), 61000);
    await github.modelComments({ ...repo, host: 'other.example' }, 1);
    now = 60999;
    await assert.rejects(github.modelComments(repo, 1));
    assert.equal(calls, 2);
    now++;
    await github.modelComments(repo, 1);
    assert.equal(calls, 3);
  }
});

test('model comments are conditional and retain only trusted model candidates', async () => {
  let count = 0;
  const trusted = { id: 1, author_association: 'OWNER', body: '<!-- py-flow:model:v1 {} -->' };
  const github = new GitHub(() => async args => {
    count++;
    if (count === 2) {
      assert.ok(args.includes('If-None-Match: "comments"'));
      return { stdout: 'HTTP/2 304 Not Modified\r\n\r\n', stderr: '', exitCode: 1 };
    }
    return { stdout: `HTTP/2 200 OK\r\nETag: "comments"\r\n\r\n${JSON.stringify([trusted,
      { ...trusted, author_association: 'NONE' }, { ...trusted, body: 'ordinary comment' }])}`, stderr: '', exitCode: 0 };
  });
  assert.deepEqual(await github.modelComments(repo, 1), [trusted]);
  assert.deepEqual(await github.modelComments(repo, 1), [trusted]);
});

test('comment pagination follows a new next link on a conditional response', async () => {
  let count = 0;
  const trusted = { id: 101, author_association: 'OWNER', body: '<!-- py-flow:model:v1 {} -->' };
  const github = new GitHub(() => async args => {
    count++;
    if (count === 1) return { stdout: 'HTTP/2 200 OK\r\nETag: "first"\r\n\r\n[]', stderr: '', exitCode: 0 };
    if (count === 2) return { stdout: 'HTTP/2 304 Not Modified\r\nLink: <https://api.github.com/example?page=2>; rel="next"\r\n\r\n', stderr: '', exitCode: 1 };
    assert.ok(args[5].endsWith('page=2'));
    return { stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify([trusted])}`, stderr: '', exitCode: 0 };
  });
  assert.deepEqual(await github.modelComments(repo, 1), []);
  assert.deepEqual(await github.modelComments(repo, 1), [trusted]);
  assert.equal(count, 3);
});

test('a permission denial does not pause the host', async () => {
  let calls = 0;
  const github = new GitHub(() => async () => {
    calls++;
    return { stdout: 'HTTP/2 403 Forbidden\r\nX-RateLimit-Remaining: 42\r\n\r\n{}', stderr: '', exitCode: 1 };
  });
  await assert.rejects(github.modelComments(repo, 1));
  await assert.rejects(github.modelComments(repo, 2));
  assert.equal(calls, 2);
  assert.equal(github.pausedUntil(repo.host), undefined);
});

test('mockup markers retain only the latest trusted post and following owner reply', async () => {
  const comment = (id: number, body: string, author_association: string) =>
    ({ id, body, author_association, created_at: new Date(id * 1000).toISOString() });
  const comments = [comment(1, '## Mockups', 'OWNER'), comment(2, 'change it', 'OWNER'),
    comment(3, '**Mockups**\nNew preview', 'COLLABORATOR'), comment(4, '## Mockups', 'NONE')];
  const github = new GitHub(() => async () => ({ stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(comments)}`, stderr: '', exitCode: 0 }));
  assert.deepEqual(await github.modelComments(repo, 7), []);
  assert.deepEqual(github.mockup(repo, 7), { at: 3000, url: 'https://github.com/example/repo/issues/7#issuecomment-3', answered: false });
  comments.push(comment(5, 'approved', 'OWNER'));
  await github.modelComments(repo, 7);
  assert.equal(github.mockup(repo, 7)?.answered, true);
});

test('merged note identifies a pull request, whose branch and closing URLs identify issues', async () => {
  const github = new GitHub(() => async () => ({ stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify({ data: { repository: { pullRequest: {
    mergedAt: new Date(5000).toISOString(), isCrossRepository: false, headRefName: 'issue/12-map',
    closingIssuesReferences: { nodes: [{ url: 'https://github.com/example/repo/issues/13' }, { url: 'https://github.com/example/other/issues/12' }] },
  } } } })}`, stderr: '', exitCode: 0 }));
  assert.deepEqual(await github.mergedIssues(repo, 50), [{ number: 13, at: 5000 }, { number: 12, at: 5000 }]);
});

test('reads and updates one pull request through the shared requests', async () => {
  const calls: string[][] = [];
  const answers: Record<string, unknown> = {
    user: { login: 'me' },
    'repos/example/repo/pulls/5': { state: 'closed', merged: true, merge_commit_sha: 'c', head: { sha: 'a', repo: { full_name: 'example/repo' } },
      base: { ref: 'main', repo: { full_name: 'example/repo' } } },
    'repos/example/repo/pulls/6': { state: 'open', merged: false, merge_commit_sha: 'trial', head: { sha: 'b', repo: null },
      base: { ref: 'main', repo: { full_name: 'example/repo' } } },
    'repos/example/repo/pulls/5/update-branch': { message: 'Updating' },
  };
  const row = { id: 1, name: 'CI', head_branch: 'b', html_url: 'u', created_at: '', updated_at: '', run_started_at: '', display_title: '', conclusion: null, check_suite_node_id: 'S_1' };
  const done = (id: number, workflow_id: number, conclusion: string) => ({ ...row, id, workflow_id, event: 'push', status: 'completed', conclusion });
  // Workflow 1 was cancelled by its newer run; workflow 2 failed and 3 was skipped.
  const runs = [{ ...row, id: 9, workflow_id: 4, event: 'push', status: 'queued' }, done(5, 1, 'success'), done(4, 1, 'cancelled'),
    done(3, 2, 'failure'), done(2, 3, 'skipped')];
  let now = 0;
  const github = new GitHub(() => async args => {
    calls.push(args);
    const body = args[5].includes('/actions/runs?') ? { workflow_runs: runs }
      : answers[args[5]];
    return { stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(body)}`, stderr: '', exitCode: 0 };
  }, () => now);
  assert.deepEqual([await github.viewer(repo), await github.viewer(repo)], ['me', 'me']);
  assert.equal(calls.length, 1);
  // The account can be switched.
  answers.user = { login: 'other' };
  now += 60 * 60_000;
  assert.equal(await github.viewer(repo), 'other');
  assert.deepEqual(await github.pull(repo, 5), { open: false, head: 'a', base: 'main', fork: false, labels: [], commit: 'c' });
  assert.deepEqual(await github.pull(repo, 6), { open: true, head: 'b', base: 'main', fork: true, labels: [], commit: undefined });
  await github.updateBranch(repo, 5, 'a');
  assert.deepEqual(calls.at(-1)!.slice(6), ['-X', 'PUT', '-f', 'expected_head_sha=a']);
  const { failures, ...counts } = await github.headRuns(repo, 'a');
  assert.deepEqual(counts, { total: 5, unfinished: 1, failed: 1 });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].conclusion, 'failure');
});
