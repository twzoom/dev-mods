import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fed, GitHub, RequestFailed } from '../server/github.ts';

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

test('ready manual PRs and passed auto PRs are watched together for closure or a new head', async () => {
  const row = { id: 'PR_a', number: 1, title: '', headRefName: 'topic', headRefOid: 'tip', url: '', updatedAt: '',
    mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', isDraft: false, isCrossRepository: false, labels: { nodes: [{ name: 'merge:manual' }] },
    closingIssuesReferences: { nodes: [] }, commits: { nodes: [] } };
  const nodes = [row, { ...row, number: 2, isDraft: true }, { ...row, number: 3, labels: { nodes: [] } }];
  const auto = (id: string, state: string) => ({ ...row, id, mergeStateStatus: 'UNKNOWN', labels: { nodes: [{ name: 'merge:auto' }] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state, contexts: { nodes: [{ status: 'COMPLETED', conclusion: state }] } } } }] } });
  const watched = { id: row.id, state: 'OPEN', headRefOid: 'tip' };
  const github = new GitHub(() => async args => {
    const body = args[5].includes('actions/runs') ? { workflow_runs: [] } : args[5].includes('/issues?') ? []
      : args.some(arg => arg.startsWith('ids[]=')) ? { data: { nodes: [watched] } }
      : { data: { repository: { pullRequests: { nodes, pageInfo: { hasNextPage: false } } } } };
    return { stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(body)}`, stderr: '', exitCode: 0 };
  });
  const { ready } = await github.snapshot(repo);
  assert.deepEqual(ready, [{ id: row.id, head: 'tip' }]);
  const changed = () => github.readyChanged(repo, ready!, () => true);
  assert.equal(await changed(), false);
  watched.headRefOid = 'new';
  assert.equal(await changed(), true);
  watched.headRefOid = 'tip';
  watched.state = 'MERGED';
  assert.equal(await changed(), true);
  watched.state = '';
  await assert.rejects(changed());
  // GitHub may not know yet whether an auto PR can merge when its checks are done.
  nodes.splice(0, 3, auto('PR_b', 'SUCCESS'), auto('PR_c', 'FAILURE'));
  assert.deepEqual((await github.snapshot(repo)).ready, [{ id: 'PR_b', head: 'tip' }]);
  Object.assign(watched, { id: 'PR_b', state: 'MERGED' });
  assert.equal(await github.readyChanged(repo, [{ id: 'PR_b', head: 'tip' }], () => true), true);
});

test('a squash merge must match the branch, head, repository and default base', async () => {
  const own = { full_name: 'Example/Repo' };
  const pr = { number: 9, state: 'closed', merged_at: '2026-01-01T00:00:00Z',
    head: { repo: own, ref: 'issue/1-map', sha: 'abc' }, base: { repo: own, ref: 'main' } };
  const github = new GitHub(() => async args => {
    assert.match(args[5], /head=example%3Aissue%2F1-map/);
    return { stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify([pr])}`, stderr: '', exitCode: 0 };
  });
  const check = (head = 'abc', base = 'main') => github.landed(repo, 'issue/1-map', head, base, () => true);
  assert.equal(await check(), 9);
  assert.equal(await check('def'), undefined);
  assert.equal(await check('abc', 'trunk'), undefined);
  pr.head.repo = { full_name: 'fork/repo' };
  assert.equal(await check(), undefined);
  pr.head.repo = own;
  pr.merged_at = '';
  assert.equal(await check(), undefined);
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
    await Promise.all([assert.rejects(github.readComments(repo, 1)), assert.rejects(github.readComments(repo, 2))]);
    assert.equal(calls, 1);
    assert.equal(github.pausedUntil(repo.host), 61000);
    await github.readComments({ ...repo, host: 'other.example' }, 1);
    now = 60999;
    await assert.rejects(github.readComments(repo, 1));
    assert.equal(calls, 2);
    now++;
    await github.readComments(repo, 1);
    assert.equal(calls, 3);
  }
});

const mockups = (id: number) =>
  ({ id, body: '## Mockups', author_association: 'OWNER', created_at: new Date(id * 1000).toISOString() });

test('comments are read conditionally and keep their markers', async () => {
  let count = 0;
  const github = new GitHub(() => async args => {
    count++;
    if (count === 2) {
      assert.ok(args.includes('If-None-Match: "comments"'));
      return { stdout: 'HTTP/2 304 Not Modified\r\n\r\n', stderr: '', exitCode: 1 };
    }
    return { stdout: `HTTP/2 200 OK\r\nETag: "comments"\r\n\r\n${JSON.stringify([mockups(1)])}`, stderr: '', exitCode: 0 };
  });
  await github.readComments(repo, 1);
  await github.readComments(repo, 1);
  assert.equal(count, 2);
  assert.equal(github.mockup(repo, 1)?.id, 1);
});

test('comment pagination follows a new next link on a conditional response', async () => {
  let count = 0;
  const github = new GitHub(() => async args => {
    count++;
    if (count === 1) return { stdout: 'HTTP/2 200 OK\r\nETag: "first"\r\n\r\n[]', stderr: '', exitCode: 0 };
    if (count === 2) return { stdout: 'HTTP/2 304 Not Modified\r\nLink: <https://api.github.com/example?page=2>; rel="next"\r\n\r\n', stderr: '', exitCode: 1 };
    assert.ok(args[5].endsWith('page=2'));
    return { stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify([mockups(101)])}`, stderr: '', exitCode: 0 };
  });
  await github.readComments(repo, 1);
  assert.equal(github.mockup(repo, 1), undefined);
  await github.readComments(repo, 1);
  assert.equal(github.mockup(repo, 1)?.id, 101);
  assert.equal(count, 3);
});

test('a permission denial does not pause the host', async () => {
  let calls = 0;
  const github = new GitHub(() => async () => {
    calls++;
    return { stdout: 'HTTP/2 403 Forbidden\r\nX-RateLimit-Remaining: 42\r\n\r\n{}', stderr: '', exitCode: 1 };
  });
  await assert.rejects(github.readComments(repo, 1));
  await assert.rejects(github.readComments(repo, 2));
  assert.equal(calls, 2);
  assert.equal(github.pausedUntil(repo.host), undefined);
});

test('mockup markers retain only the latest trusted post and following owner reply', async () => {
  const comment = (id: number, body: string, author_association: string) =>
    ({ id, body, author_association, created_at: new Date(id * 1000).toISOString() });
  const comments = [comment(1, '## Mockups', 'OWNER'), comment(2, 'change it', 'OWNER'),
    comment(3, '**Mockups**\nNew preview', 'COLLABORATOR'), comment(4, '## Mockups', 'NONE')];
  const github = new GitHub(() => async () => ({ stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(comments)}`, stderr: '', exitCode: 0 }));
  await github.readComments(repo, 7);
  assert.deepEqual(github.mockup(repo, 7), { id: 3, decisions: new Map(), at: 3000, url: 'https://github.com/example/repo/issues/7#issuecomment-3', answered: false });
  comments.push(comment(5, 'approved', 'OWNER'));
  await github.readComments(repo, 7);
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
  answers['repos/example/repo/pulls/5'] = { ...answers['repos/example/repo/pulls/5'] as object, closed_at: '1970-01-01T00:00:05Z' };
  assert.equal((await github.pull(repo, 5)).closedAt, 5000);
  answers['repos/example/repo/pulls/5'] = { ...answers['repos/example/repo/pulls/5'] as object, closed_at: undefined };
  assert.deepEqual(await github.pull(repo, 6), { open: true, head: 'b', base: 'main', fork: true, labels: [], commit: undefined });
  await github.updateBranch(repo, 5, 'a');
  assert.deepEqual(calls.at(-1)!.slice(6), ['-X', 'PUT', '-f', 'expected_head_sha=a']);
  const { failures, ...counts } = await github.headRuns(repo, 'a');
  assert.deepEqual(counts, { total: 5, unfinished: 1, failed: 1 });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].conclusion, 'failure');
});

test('issue links and outcomes', async () => {
  const row = (number: number, more: object) => ({ number, title: 'Example', body: '', html_url: '', created_at: '', updated_at: '',
    labels: [], assignees: [], ...more });
  const linked = (number: number, state: string, name = 'example/repo') =>
    ({ number, state, repository_url: `https://api.github.com/repos/${name}` });
  const closing = (state: string, ...nodes: object[]) => ({ data: { repository: { issue: { state, closedByPullRequestsReferences: { nodes } } } } });
  const merged = { merged: true, baseRefName: 'main', repository: { nameWithOwner: 'Example/Repo' } };
  const calls: string[] = [];
  let graph: unknown;
  const pull = (more: object) => ({ state: 'closed', merged: true, merge_commit_sha: 'c', head: { sha: 'a' }, base: { ref: 'main' }, ...more });
  const answers: Record<string, unknown> = {
    'repos/example/repo/actions/runs?per_page=8': { workflow_runs: [] },
    'repos/example/repo/issues?state=open&per_page=100&page=1': [
      row(1, { issue_dependencies_summary: { blocked_by: 1 }, sub_issues_summary: { total: 2, completed: 2 } }),
      row(2, { issue_dependencies_summary: { blocked_by: 0 }, sub_issues_summary: { total: 2, completed: 1 } }), row(3, {})],
    'repos/example/repo/issues/1/dependencies/blocked_by?per_page=100&page=1': [linked(9, 'closed')],
    'repos/example/repo/issues/1/dependencies/blocked_by?per_page=100&page=2': [linked(4, 'open', 'example/other')],
    'repos/example/repo/issues/2/sub_issues?per_page=100&page=1': [{ number: 5, state: 'open' }],
    'repos/example/other/issues/4': { state: 'open' },
    'repos/example/repo/pulls/7': pull({}), 'repos/example/repo/pulls/8': pull({ base: { ref: 'topic' } }),
    'repos/example/repo/pulls/9': pull({ merged: false }),
  };
  const github = new GitHub(() => async args => {
    calls.push(args[5]);
    const body = args[5] === 'graphql' ? graph : answers[args[5]];
    const link = args[5].endsWith('blocked_by?per_page=100&page=1') ? 'Link: <https://api.github.com/x?page=2>; rel="next"\r\n' : '';
    return { stdout: `HTTP/2 200 OK\r\n${link}\r\n${JSON.stringify(body)}`, stderr: '', exitCode: 0 };
  });
  graph = { data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } } };
  // A host without dependencies and sub-issues leaves the fields out.
  assert.deepEqual([...(await github.snapshot(repo)).issueLinks], [[1, { blocked: true, parts: false, counts: '1,,2,2' }],
    [2, { blocked: false, parts: true, counts: '0,,2,1' }], [3, { blocked: undefined, parts: undefined, counts: ',,,' }]]);
  assert.deepEqual(await github.linked(repo, 1, 'dependencies/blocked_by'), [{ repo: 'example/repo', number: 9, open: false },
    { repo: 'example/other', number: 4, open: true }]);
  await assert.rejects(github.linked(repo, 2, 'sub_issues'), /Invalid linked issues/);
  assert.equal(await github.isOpen(repo, 'example/other', 4), true);

  calls.length = 0;
  assert.equal(await github.outcome(repo, 1, 'main', 7), 'merged');
  assert.deepEqual(calls, ['repos/example/repo/pulls/7']);
  graph = closing('CLOSED', { ...merged, baseRefName: 'topic' }, { ...merged, merged: false },
    { ...merged, repository: { nameWithOwner: 'example/other' } });
  assert.equal(await github.outcome(repo, 1, 'main', 8), 'closed');
  assert.equal(await github.outcome(repo, 1, 'main', 9), 'closed');
  graph = closing('CLOSED', merged);
  assert.equal(await github.outcome(repo, 1, 'main'), 'merged');
  graph = closing('OPEN', merged);
  assert.equal(await github.outcome(repo, 1, 'main'), 'open');
  graph = { data: { repository: { issue: null } } };
  await assert.rejects(github.outcome(repo, 1, 'main'), /unavailable/);
});

const ok = (body: unknown) => ({ stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(body)}`, stderr: '', exitCode: 0 });
const row = (index: number, head: string) => ({ filename: `f${index}.py`, status: 'modified', sha: `blob${index}`, additions: 1, deletions: 0,
  patch: '@@ -1 +1,2 @@\n a\n+b', contents_url: `https://api.github.com/repos/example/repo/contents/f${index}.py?ref=${head}` });

test('a diff too large for one answer is read in smaller pages', async () => {
  const calls: string[] = [];
  let heads = ['one', 'two'];
  const github = new GitHub(() => async args => {
    const path = args[5];
    calls.push(path);
    const head = heads[0];
    if (path.includes('/compare/')) return ok({ merge_base_commit: { sha: 'fork-point' } });
    if (path.endsWith('/pulls/3')) {
      return ok({ title: 'Title', html_url: 'https://github.com/example/repo/pull/3', state: 'open', head: { sha: head, ref: 'topic' },
        base: { sha: 'base', ref: 'main' }, user: { login: 'rosa' }, commits: 2, additions: 112, deletions: 0, changed_files: 112 });
    }
    // A push between the two reads.
    if (heads.length > 1) heads = heads.slice(1);
    const [, size, page] = /per_page=(\d+)&page=(\d+)/.exec(path)!.map(Number);
    const files = Array.from({ length: 112 }, (_, index) => row(index, heads[0])).slice((page - 1) * size, page * size);
    // File 25 is so large that only a page of its own can hold it.
    const large = files.some(file => file.filename === 'f25.py') && size > 1;
    return { ...ok(files), ...large && { stdout: 'HTTP/2 200 OK\r\n\r\n[{', isStdoutTruncated: true, exitCode: 1 } };
  });
  const diff = await github.pullDiff(repo, 3);
  assert.equal(diff.head, 'two');
  assert.equal(diff.mergeBase, 'fork-point');
  assert.deepEqual(diff.files.map(file => file.path), Array.from({ length: 112 }, (_, index) => `f${index}.py`));
  assert.deepEqual(diff.files[0], { path: 'f0.py', status: 'modified', sha: 'blob0', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n a\n+b' });
  assert.ok(calls.includes('repos/example/repo/pulls/3/files?per_page=1&page=26'));
  assert.ok(calls.includes('repos/example/repo/pulls/3/files?per_page=100&page=2'));
  assert.ok(calls.includes('repos/example/repo/compare/base...two?per_page=1&page=2'));
});

test('a file named like a list is read as a file, and a missing one is no failure', async () => {
  const github = new GitHub(() => async args => args[5].includes('/gone.py')
    ? { stdout: 'HTTP/2 404 Not Found\r\n\r\n{"message":"Not Found"}', stderr: '', exitCode: 1 }
    : args[5].includes('/git/blobs/') ? ok({ content: Buffer.from('large').toString('base64') })
      : args[5].includes('/big') ? ok({ sha: 'x', content: '' }) : ok({ sha: 'x', content: Buffer.from('é\n').toString('base64') }));
  assert.equal(await github.text(repo, 'a b/issues', 'tip'), 'é\n');
  assert.equal(await github.text(repo, 'comments', 'tip'), 'é\n');
  assert.equal(await github.text(repo, 'big', 'tip'), 'large');
  assert.equal(await github.text(repo, 'gone.py', 'tip'), undefined);
});

test('a refusal keeps GitHub\'s words out of its message', async () => {
  const github = new GitHub(() => async () => ({ stdout: 'HTTP/2 422 Unprocessable\r\n\r\n{"message":"Bad","errors":["User can only have one pending review",{"message":"secret words"}]}',
    stderr: '', exitCode: 1 }));
  await assert.rejects(github.reviews(repo, 3), (error: RequestFailed) => {
    assert.ok(error instanceof RequestFailed);
    assert.deepEqual([error.message, error.status, error.reason], ['GitHub request failed', 422, 'Bad User can only have one pending review secret words']);
    return true;
  });
});

test('a command gets its input on stdin, also one that does not read it', async () => {
  const text = 'é"`$\n'.repeat(100_000);
  const echo = 'let n = 0; process.stdin.on("data", d => { n += d.length }).on("end", () => console.log(n))';
  assert.deepEqual(await fed(text)(process.execPath, ['-e', echo], {}), { stdout: `${Buffer.byteLength(text)}\n`, stderr: '' });
  await assert.rejects(fed(text)(process.execPath, ['-e', 'console.log("out"); process.exit(1)'], {}) as Promise<unknown>,
    (error: { stdout: string }) => error.stdout === 'out\n');
});
