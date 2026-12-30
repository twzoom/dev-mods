import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { parsePrs } from '../../plugins/gh-status/hooks/gh.ts';
import { GitHub, RequestFailed, slug } from '../server/github.ts';
import { Keeper } from '../server/keep.ts';
import { MergeReady } from '../server/mergeReady.ts';
import { Refresh } from '../server/refresh.ts';
import { repository, run } from './repository.ts';

const repo = { folder: 'repo', host: 'github.com', owner: 'example', name: 'repo' };
const initial = { runs: [], prs: [], issues: [], hasStatuses: false, pending: ['check'] };

test('pending checks are polled once per interval, failures retain data, actions refresh', async t => {
  let now = 1000000;
  let full = 0;
  let checks = 0;
  let fraction = 1;
  let pending = true;
  let fail = false;
  class Fake extends GitHub {
    override async snapshot() {
      full++;
      if (fail) throw Error('Unavailable');
      return { ...initial, pending: pending ? ['check'] : [] };
    }
    override async checks() { checks++; return pending; }
    override fraction() { return fraction; }
  }
  const refresh = new Refresh('.', new Fake(() => async () => { throw Error('unexpected command'); }), () => now,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: ['main'], revision: 'a', worktrees: [] }));
  t.after(() => refresh.close());
  const tick = async () => { await refresh.reconcile([repo]); await setImmediate(); };
  await tick();
  assert.equal(full, 1);
  now += 30000;
  await tick();
  assert.equal(checks, 1);
  fraction = .19;
  now += 30000;
  await tick();
  assert.equal(checks, 1);
  pending = false;
  now += 30000;
  await tick();
  assert.equal(checks, 2);
  assert.equal(full, 2);
  const fetchedAt = refresh.state([repo]).repos[0].fetchedAt;
  fraction = .04;
  now += 1200000;
  await tick();
  assert.equal(full, 2);
  fail = true;
  await assert.rejects(refresh.action(repo, async () => { throw Error('Action failed'); }));
  await setImmediate();
  assert.equal(full, 3);
  assert.equal(refresh.state([repo]).repos[0].fetchedAt, fetchedAt);
  assert.equal(refresh.state([repo]).repos[0].stale, true);
  fail = false;
  await refresh.refresh(slug(repo));
  assert.equal(refresh.state([repo]).repos[0].stale, false);
  fraction = 0;
  await refresh.refresh(slug(repo));
  assert.equal(full, 4);
  fraction = 1;
  await tick();
  assert.equal(full, 5);
  pending = true;
  await refresh.refresh(slug(repo));
  const previous = checks;
  now += 600000;
  await tick();
  assert.equal(full, 7);
  assert.equal(checks, previous);
});

test('an external merge refreshes ready PRs even during unrelated checks, respecting quotas and retrying errors', async t => {
  let now = 1000000, fraction = 1, polls = 0, full = 0, merged = false, fail = false, badCheck = false;
  const prs = parsePrs(JSON.stringify([{ number: 5, headRefName: 'issue/4-map', headRefOid: 'tip',
    mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', labels: [{ name: 'merge:manual' }] }]));
  class Fake extends GitHub {
    override async snapshot() {
      full++;
      return { ...initial, pending: full === 1 ? [] : ['check'], prs: merged ? [] : prs,
        ready: merged ? undefined : [{ id: 'x', head: 'tip' }] } as never;
    }
    override fraction() { return fraction; }
    override async viewer() { return 'other'; }
    override async checks() { if (badCheck) throw Error('bad check'); return true; }
    override async readyChanged() { polls++; if (fail) throw Error('offline'); return merged; }
    override async pull() { return { open: false, head: 'tip', base: 'main', fork: false, commit: 'merged' }; }
  }
  const refresh = new Refresh('.', new Fake(() => async () => { throw Error('unexpected command'); }), () => now,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }));
  t.after(() => refresh.close());
  const tick = async () => { now += 30000; await refresh.reconcile([repo]); await setImmediate(); };
  const row = () => refresh.state([repo]).repos[0];
  await tick();
  await tick();
  assert.deepEqual([polls, full], [1, 1]);
  fraction = .19;
  await tick();
  assert.equal(polls, 1);
  fail = true;
  await tick();
  assert.equal(row().stale, true);
  assert.equal(row().prs?.length, 1);
  fail = false;
  fraction = .04;
  await tick(); await tick();
  assert.equal(polls, 2);
  fraction = 1;
  await tick();
  assert.deepEqual([full, row().stale], [2, false]);
  badCheck = true;
  merged = true;
  await tick();
  assert.equal(row().stale, true);
  await tick();
  assert.deepEqual([polls, full, row().prs, row().stale], [2, 3, [], false]);
  badCheck = merged = false;
  await refresh.action(repo, async () => {});
  await setImmediate();
  merged = true;
  await tick();
  assert.deepEqual([polls, full, row().prs], [3, 5, []]);
});

test('a session folder refreshes the repository that holds it', async t => {
  let full = 0;
  let locals = 0;
  class Fake extends GitHub {
    override async snapshot() { full++; return { ...initial, pending: [] }; }
    override fraction() { return 1; }
  }
  const root = resolve('dev');
  const refresh = new Refresh(root, new Fake(() => async () => { throw Error('unexpected command'); }), Date.now,
    async () => { locals++; return { branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }; });
  t.after(() => refresh.close());
  await refresh.reconcile([repo]);
  await setImmediate();
  refresh.touched(resolve(root, 'elsewhere'));
  await setImmediate();
  assert.deepEqual([full, locals], [1, 1]);
  refresh.touched(resolve(root, 'repo', '.claude', 'worktrees', '3'));
  await setImmediate();
  assert.deepEqual([full, locals], [2, 2]);
});

test('turn bursts coalesce while an action refreshes immediately and satisfies pending turns', async t => {
  let now = 1000000;
  let full = 0;
  class Fake extends GitHub {
    override async snapshot() { full++; return { ...initial, pending: [] }; }
  }
  const root = resolve('dev');
  const refresh = new Refresh(root, new Fake(() => async () => { throw Error('unexpected command'); }), () => now,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }));
  t.after(() => refresh.close());
  const tick = async () => { await refresh.reconcile([repo]); await setImmediate(); };
  const touched = async () => { refresh.touched(resolve(root, 'repo')); await setImmediate(); };
  await tick(); await touched(); await touched();
  assert.equal(full, 2);
  now += 119999; await tick();
  assert.equal(full, 2);
  now++; await tick();
  assert.equal(full, 3);
  await touched();
  await refresh.action(repo, async () => {}); await setImmediate();
  assert.equal(full, 4);
  now += 120000; await tick();
  assert.equal(full, 4);
});

test('a busy turn retains pending work for its repo while notes refresh immediately', async t => {
  const second = { ...repo, folder: 'second', name: 'second' };
  let now = 1000000;
  const calls: string[] = [];
  let release!: () => void;
  let blocked = false;
  class Fake extends GitHub {
    override async snapshot(r: typeof repo) {
      calls.push(r.name);
      if (blocked && r === repo) await new Promise<void>(done => { release = done; });
      return { ...initial, pending: [] };
    }
  }
  const root = resolve('dev');
  const refresh = new Refresh(root, new Fake(() => async () => { throw Error('unexpected command'); }), () => now,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }));
  t.after(() => refresh.close());
  const tick = async () => { await refresh.reconcile([repo, second]); await setImmediate(); };
  await tick();
  blocked = true;
  refresh.touched(resolve(root, repo.folder)); await setImmediate();
  refresh.touched(resolve(root, repo.folder));
  refresh.touched(resolve(root, second.folder)); await setImmediate();
  assert.deepEqual(calls, ['repo', 'second', 'repo', 'second']);
  const note = refresh.refresh(slug(repo));
  blocked = false; release(); await note;
  assert.deepEqual(calls, ['repo', 'second', 'repo', 'second', 'repo']);
  now += 120000; await tick();
  assert.equal(calls.length, 5);
});

test('unchanged issue timestamps reuse comments while local hints are refreshed', async t => {
  let updatedAt = 'first';
  const calls: number[] = [];
  let enrichments = 0;
  let failOnce = true;
  class Fake extends GitHub {
    override async snapshot() {
      return { ...initial, pending: [], issues: [1, 2].map(number => ({ number, labels: [], assignees: [],
        title: 'issue', url: '', updatedAt: number === 1 ? updatedAt : 'fixed' })) } as never;
    }
    override async readComments(_repo: typeof repo, number: number) {
      calls.push(number);
      if (number === 2 && failOnce) { failOnce = false; throw Error('Unavailable'); }
    }
  }
  const refresh = new Refresh('.', new Fake(() => async () => { throw Error('unexpected command'); }), Date.now,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }),
    async () => { enrichments++; });
  t.after(() => refresh.close());
  await refresh.reconcile([repo]); await setImmediate();
  await refresh.refresh(slug(repo));
  assert.deepEqual(calls, [1, 2, 2]);
  await refresh.refresh(slug(repo));
  assert.deepEqual(calls, [1, 2, 2]);
  updatedAt = 'second';
  await refresh.refresh(slug(repo));
  assert.deepEqual(calls, [1, 2, 2, 1]);
  assert.equal(enrichments, 4);
});

test('a comment limit keeps the previous snapshot and stops reads until expiry', async t => {
  let now = 1000;
  let updatedAt = 'first';
  let limited = false;
  const calls: string[] = [];
  class Fake extends GitHub {
    override async snapshot() {
      return { ...initial, pending: [], issues: [1, 2].map(number => ({ number, labels: [], assignees: [],
        title: updatedAt, url: '', updatedAt })), issueLinks: new Map([1, 2].map(number => [number, { blocked: false, parts: false }])) } as never;
    }
    override async finished() { return []; }
  }
  const github = new Fake(() => async args => {
    calls.push(args[5]);
    return limited ? { stdout: 'HTTP/2 429 Limit\r\nRetry-After: 60\r\n\r\n{}', stderr: '', exitCode: 1 }
      : { stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '', exitCode: 0 };
  }, () => now);
  const refresh = new Refresh('.', github, () => now,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }), async () => {});
  t.after(() => refresh.close());
  await refresh.reconcile([repo]); await setImmediate();
  assert.equal(calls.length, 2);
  updatedAt = 'second'; limited = true; now += 1000;
  await refresh.refresh(slug(repo));
  assert.equal(calls.length, 3);
  const stale = refresh.state([repo]);
  assert.equal(stale.repos[0].issues![0].title, 'first');
  assert.equal(stale.repos[0].fetchedAt, 1000);
  assert.equal(stale.pauses[repo.host], 62000);
  await refresh.refresh(slug(repo));
  refresh.touched(resolve('repo'));
  await refresh.action(repo, async () => {});
  await assert.rejects(refresh.search(repo, 'issue'), /limit reached/);
  assert.throws(() => refresh.merge(repo, 1, 'a'), /limit reached/);
  assert.throws(() => refresh.cleanupPlan(repo), /limit reached/);
  assert.throws(() => refresh.cleanupRun(repo, []), /limit reached/);
  now = 61999; await refresh.reconcile([repo]); await setImmediate();
  assert.equal(calls.length, 3);
  now++; limited = false; await refresh.reconcile([repo]); await setImmediate();
  assert.equal(calls.length, 5);
  assert.equal(refresh.state([repo]).repos[0].issues![0].title, 'second');
});

test('merge verification rechecks the host pause after the merge command', async t => {
  let paused = false;
  let calls = 0;
  class Fake extends GitHub {
    override pausedUntil() { return paused ? Date.now() + 60000 : undefined; }
  }
  const refresh = new Refresh('.', new Fake(() => async () => { throw Error('unexpected request'); }), Date.now,
    undefined, undefined, (() => async () => {
      calls++; paused = true;
      return { stdout: '', stderr: '', exitCode: 0 };
    }) as never);
  t.after(() => refresh.close());
  await assert.rejects(refresh.merge(repo, 1, 'a'), /limit reached/);
  assert.equal(calls, 1);
});

test('a check poll limit defers the snapshot until the host resumes', async t => {
  let now = 1000;
  let full = 0;
  let checks = 0;
  class Fake extends GitHub {
    override async snapshot() { full++; return initial; }
    override async finished() { return []; }
  }
  const github = new Fake(() => async () => {
    checks++;
    return { stdout: 'HTTP/2 403 Limit\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 91\r\n\r\n{}', stderr: '', exitCode: 1 };
  }, () => now);
  const refresh = new Refresh('.', github, () => now,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }));
  t.after(() => refresh.close());
  const tick = async () => { await refresh.reconcile([repo]); await setImmediate(); };
  await tick();
  now = 31000; await tick();
  assert.equal(checks, 1);
  assert.equal(refresh.state([repo]).repos[0].fetchedAt, 1000);
  now = 90999; await tick();
  assert.deepEqual([full, checks], [1, 1]);
  now++; await tick();
  assert.deepEqual([full, checks], [2, 1]);
  assert.equal(refresh.state([repo]).repos[0].fetchedAt, now);
});

test('state adds merge status and tiers, and a failed tier load keeps issues', async t => {
  const pr = { number: 2, isDraft: true, checks: 'pass', conflicts: false, behind: false, mergeState: 'CLEAN',
    review: '', closes: [], title: 'x', branch: 'x' };
  const issue = { number: 1, url: 'u/1', title: 'One', labels: [], assignees: [], status: '' };
  class Fake extends GitHub {
    override async snapshot() {
      return { ...initial, pending: [], defaultBranch: 'trunk', prs: [pr], issues: [{ ...issue }] } as never;
    }
  }
  const local = async () => ({ branch: 'trunk', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] });
  for (const fails of [false, true]) {
    const refresh = new Refresh('.', new Fake(() => async () => { throw Error('unexpected command'); }), Date.now, local,
      async (_root, _repo, issues) => {
        if (fails) throw Error('py-flow is missing');
        issues[0].coding = { tier: 'balanced' };
      });
    t.after(() => refresh.close());
    await refresh.reconcile([repo]);
    await setImmediate();
    const [state] = refresh.state([repo]).repos;
    assert.equal(state.defaultBranch, 'trunk');
    assert.deepEqual(state.prs![0].merge, { state: 'blocked', reasons: ['draft'] });
    assert.equal(state.issues!.length, 1);
    assert.equal(state.issues![0].coding?.tier, fails ? undefined : 'balanced');
  }
});

test('setup is cached per main revision', async t => {
  class Fake extends GitHub {
    override async snapshot() { return { ...initial, defaultBranch: 'trunk', pending: [] }; }
    override fraction() { return 1; }
  }
  let key = 'one';
  let fail = false;
  let reads = 0;
  const seen: (string | undefined)[] = [];
  const found = { branch: 'trunk', revision: 'a', sections: [], differences: 0 };
  const refresh = new Refresh('.', new Fake(() => async () => { throw Error('unexpected command'); }), Date.now,
    async () => ({ branch: 'trunk', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }),
    undefined, undefined, async (_root, _repo, branch, previous) => {
      seen.push(branch);
      if (fail) throw Error('No trunk branch');
      if (previous === key) return { key };
      reads++;
      return { key, setup: { ...found, revision: key } };
    });
  t.after(() => refresh.close());
  await refresh.reconcile([repo]);
  await setImmediate();
  await refresh.setup('repo');
  const state = () => refresh.state([repo]).repos[0];
  assert.equal(seen.at(-1), 'trunk');
  assert.equal(reads, 1);
  await refresh.local('repo');
  await setImmediate();
  assert.equal(reads, 1);
  key = 'two';
  await refresh.setup('repo');
  assert.equal(reads, 2);
  fail = true;
  await refresh.setup('repo');
  assert.equal(state().setup!.revision, 'two');
  assert.equal(state().setupError, 'No trunk branch');
  fail = false;
  await refresh.setup('repo');
  assert.equal(state().setupError, undefined);
});

test('a mockup on an old issue is read past the hint limit, retried, linked and cleared by a reply', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-mockups-'));
  const notes = join(directory, 'events', 'pr-flow');
  await mkdir(notes, { recursive: true });
  await writeFile(join(notes, 'a'.repeat(64) + '.json'),
    JSON.stringify({ v: 1, repo: slug(repo), number: 1001, kind: 'mockups' }));
  const start = Date.now();
  const comment = (id: number, body: string, at: number) =>
    ({ id, body, author_association: 'OWNER', created_at: new Date(at).toISOString() });
  const second = [comment(2, '## Mockups', start)];
  let failures = 2;
  let updatedAt = 'first';
  const runner = () => async (args: string[]) => {
    const endpoint = args.find(arg => arg.includes('/comments?'));
    if (!endpoint) return { stdout: '[]', stderr: '', exitCode: 0 };
    const first = endpoint.endsWith('page=1');
    if (!first && failures-- > 0) return { stdout: 'HTTP/2 502\r\n\r\n', stderr: '', exitCode: 1 };
    const link = first ? '\r\nLink: <https://api.github.com/next?page=2>; rel="next"' : '';
    const body = JSON.stringify(first ? [comment(1, 'Plan', start - 1000)] : second);
    return { stdout: `HTTP/2 200 OK${link}\r\n\r\n${body}`, stderr: '', exitCode: 0 };
  };
  class Fake extends GitHub {
    override async snapshot() {
      return { ...initial, pending: [], issues: Array.from({ length: 1001 }, (_, index) => ({ number: index + 1,
        labels: [], assignees: [], title: 'issue', url: '', updatedAt: index === 1000 ? updatedAt : undefined })) } as never;
    }
    override async readComments(...args: Parameters<GitHub['readComments']>) {
      if (args[1] === 1001) await super.readComments(...args);
    }
  }
  const root = resolve('.');
  const app = new Refresh(root, new Fake(runner), () => Date.now() + 5000,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }),
    async () => {}, runner);
  t.after(async () => { app.close(); await rm(directory, { recursive: true, force: true }); });
  app.threads = () => [{ id: 'one', name: 'repo-1001', cwd: join(root, 'repo'), state: 'finished', at: start + 100,
    turnAt: start - 500 }];
  await app.start(directory);
  await app.reconcile([repo]);
  await app.refresh(slug(repo));
  const row = async () => (await app.sessionList([repo]))[0];
  assert.equal((await row()).phase, 'mockups');
  assert.equal((await row()).mockupsUrl, undefined);
  await app.refresh(slug(repo));
  assert.equal((await row()).mockupsUrl, 'https://github.com/example/repo/issues/1001#issuecomment-2');
  second.push(comment(3, 'Approved', start + 1000));
  updatedAt = 'second';
  await app.refresh(slug(repo));
  assert.equal((await row()).phase, 'idle');
});

test('a local rescan during a remote lookup keeps the verified merged tip', async t => {
  const { path, root } = await repository(t);
  const checkout = { ...repo, folder: 'checkout' };
  run(path, 'checkout', '-qb', 'old');
  await writeFile(join(path, 'a.txt'), 'old');
  run(path, 'commit', '-qam', 'old');
  run(path, 'checkout', '-q', 'main');
  await writeFile(join(path, 'a.txt'), 'new');
  run(path, 'commit', '-qam', 'new');
  const lookup = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let calls = 0;
  class Fake extends GitHub {
    override async snapshot() { return { ...initial, defaultBranch: 'main', pending: [] } as never; }
    override async landed() { calls++; lookup.resolve(); await release.promise; return 7; }
  }
  const refresh = new Refresh(root, new Fake(() => async () => { throw Error('unexpected command'); }));
  t.after(() => refresh.close());
  await refresh.reconcile([checkout]);
  await lookup.promise;
  const rescan = refresh.branches(checkout.folder);
  release.resolve();
  await rescan;
  const { flights } = refresh.state([checkout]).repos[0];
  assert.equal(calls, 1);
  assert.equal(flights?.landed?.[0].pr, 7);
  assert.deepEqual(flights?.conflicts, []);
});

test('branch checks retain a good scan on error and clear resolved conflicts on local refresh', async t => {
  t.after(() => refresh.close());
  const { path, root } = await repository(t);
  const checkout = { ...repo, folder: 'checkout' };
  for (const name of ['issue/1-edit', 'issue/2-edit']) {
    run(path, 'checkout', '-qb', name, 'main');
    await writeFile(resolve(path, 'a.txt'), name);
    run(path, 'commit', '-qam', 'edit');
  }
  const issue = { number: 3, title: 'Update', labels: [], assignees: [], status: '' };
  class Fake extends GitHub {
    override async snapshot() {
      return { ...initial, defaultBranch: 'main', issues: [issue], issueBodies: new Map([[3, 'See a.txt']]), pending: [] } as never;
    }
    override async readComments() {}
  }
  const refresh = new Refresh(root, new Fake(() => async () => { throw Error('unexpected command'); }),
    Date.now, undefined, async () => {});
  const current = () => refresh.state([checkout]).repos[0];
  await refresh.reconcile([checkout]);
  await refresh.refresh(slug(checkout));
  const checking = refresh.branches(checkout.folder);
  assert.equal(current().flightPending, true);
  await checking;
  assert.equal(current().flightPending, false);
  assert.equal(current().flights?.conflicts.length, 1, JSON.stringify(current()));
  assert.equal(current().issues?.[0].overlaps?.[0].path, 'a.txt');
  assert.ok(!JSON.stringify(current()).includes('See a.txt'));
  run(path, 'remote', 'set-url', 'origin', resolve(root, 'missing.git'));
  await refresh.branches(checkout.folder, true);
  assert.match(current().flightError!, /last result/);
  assert.equal(current().flights?.conflicts.length, 1);
  run(path, 'branch', '-D', 'issue/1-edit');
  await refresh.local(checkout.folder);
  await refresh.branches(checkout.folder);
  assert.deepEqual(current().flights?.conflicts, []);
  assert.deepEqual(current().issues?.[0].overlaps?.[0].branches, ['issue/2-edit']);
});

test('a live dashboard keeps an own branch current and logs updates and merges', async t => {
  let refresh: Refresh;
  let keeper: Keeper;
  t.after(async () => { await keeper.close(); refresh.close(); });
  const { path, root, remote } = await repository(t);
  const checkout = { ...repo, folder: 'checkout' };
  const name = 'issue/1-edit';
  const oid = (ref: string) => run(remote, 'rev-parse', ref).trim();
  run(path, 'checkout', '-qb', name);
  run(path, 'commit', '-q', '--allow-empty', '-m', 'edit');
  run(path, 'push', '-q', 'origin', name);
  run(path, 'checkout', '-q', 'main');
  run(path, 'worktree', 'add', '-q', join(root, 'tree'), name);
  await writeFile(join(path, 'new.txt'), 'new');
  run(path, 'add', '.');
  run(path, 'commit', '-qm', 'main moves');
  run(path, 'push', '-q', 'origin', 'main');
  const before = oid(name);
  let merged = false;
  class Fake extends GitHub {
    override async snapshot() {
      return { ...initial, pending: [], defaultBranch: 'main', prs: merged ? [] : parsePrs(JSON.stringify([{ number: 5,
        author: { login: 'me' }, headRefName: name, headRefOid: oid(name), baseRefName: 'main' }])) } as never;
    }
    override async viewer() { return 'me'; }
    override async pull() { return { open: !merged, head: oid(name), base: 'main', fork: false, commit: merged ? 'landed' : undefined }; }
  }
  const commands: string[][] = [];
  refresh = new Refresh(root, new Fake(() => async () => { throw Error('unexpected request'); }), Date.now, undefined,
    async () => {}, (() => async (args: string[]) => {
      commands.push(args);
      if (args[0] === 'claude') return { stdout: '[]', stderr: '', exitCode: 0 };
      if (args[2] === 'merge' && args.at(-1) === oid(name)) merged = true;
      // gh can't confirm the merge.
      return { stdout: '', stderr: '', exitCode: args[2] === 'view' ? 1 : 0 };
    }) as never);
  keeper = refresh.keeper = new Keeper(refresh.source(async () => {}));
  await refresh.start(join(root, 'state'));
  await refresh.reconcile([checkout]);
  const state = () => refresh.state([checkout]).repos[0];
  for (let tries = 0; !(state().activity?.length && state().prs?.[0].head === oid(name) && !state().keeping?.updating &&
    !state().keeping?.held.length) && tries < 300; tries++) {
    await setTimeout(50);
    await refresh.sessionList([checkout]);
    await refresh.reconcile([checkout]);
  }
  assert.notEqual(oid(name), before);
  assert.equal(run(join(root, 'tree'), 'rev-parse', 'HEAD').trim(), oid(name));
  assert.deepEqual(state().keeping, { updating: undefined, held: [], pull: [] });
  // A commit that is no longer the newest one is not merged.
  assert.deepEqual(await refresh.merge(checkout, 5, before),
    { merged: false, message: '#5 changed since it was checked. Check it and merge again.' });
  assert.deepEqual(await refresh.merge(checkout, 5, oid(name)), { merged: true, message: 'Merged #5' });
  assert.deepEqual(commands.filter(args => args[2] === 'merge').map(args => args.slice(-2)),
    [['--match-head-commit', before], ['--match-head-commit', oid(name)]]);
  assert.deepEqual(state().activity!.map(({ kind, via, pr, head, commit }) => ({ kind, via, pr, head, commit })), [
    { kind: 'merge', via: 'button', pr: 5, head: oid(name), commit: 'landed' },
    { kind: 'update', via: 'worktree', pr: 5, head: before, commit: oid(name) },
  ]);
});

/** Merge ready on the real queue and refresh: #5, from another machine, is current and has passed its checks. */
async function readyRun(t: TestContext) {
  let refresh: Refresh;
  let runner: MergeReady;
  t.after(async () => { await runner.close(); refresh.close(); });
  const { path, root, remote } = await repository(t);
  const checkout = { ...repo, folder: 'checkout' };
  const name = 'issue/1-edit';
  const oid = (ref: string) => run(remote, 'rev-parse', ref).trim();
  run(path, 'push', '-q', 'origin', `main:${name}`);
  /** A commit on a branch of origin, with `parents`. */
  const commit = (branch: string, ...parents: string[]) => {
    const made = run(path, 'commit-tree', `${oid('main')}^{tree}`, ...parents.flatMap(parent => ['-p', parent]), '-m', branch).trim();
    run(path, 'push', '-q', 'origin', `${made}:refs/heads/${branch}`);
    return made;
  };
  commit(name, oid('main'));
  const state = { now: 1_000_000, checks: 'pass', unfinished: 0, merged: [] as { head: string; main: string }[], updates: 0, polls: 0,
    onRuns: async () => {}, polled: async () => {}, waits: async () => {} };
  class Fake extends GitHub {
    override async snapshot() {
      const prs = state.merged.length ? [] : parsePrs(JSON.stringify([{ number: 5, author: { login: 'me' }, headRefName: name,
        headRefOid: oid(name), baseRefName: 'main', mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', labels: [{ name: 'merge:manual' }] }]));
      const data = { ...initial, defaultBranch: 'main', prs: prs.map(pr => ({ ...pr, checks: state.checks })) };
      await setTimeout(5);
      return data as never;
    }
    override async checks() { state.polls++; await state.polled(); return true; }
    override async viewer() { return 'me'; }
    override async headRuns() { const { unfinished } = state; await state.onRuns(); return { total: 1, unfinished, failed: 0 }; }
    override async pull() { return { open: !state.merged.length, head: oid(name), base: 'main', fork: false, commit: undefined }; }
    override async updateBranch() { state.updates++; commit(name, oid(name), oid('main')); }
  }
  refresh = new Refresh(root, new Fake(() => async () => { throw Error('unexpected request'); }), () => state.now, undefined,
    async () => {}, (() => async (args: string[]) => {
      if (args[0] === 'claude') return { stdout: '[]', stderr: '', exitCode: 0 };
      if (args[2] === 'merge') state.merged.push({ head: args.at(-1)!, main: oid('main') });
      return { stdout: state.merged.length ? 'MERGED' : 'OPEN', stderr: '', exitCode: 0 };
    }) as never);
  const source = refresh.source(async () => { state.now += 30_000; await state.waits(); });
  runner = refresh.mergeReady = new MergeReady(source, () => state.now);
  await refresh.start(join(root, 'state'));
  await refresh.reconcile([checkout]);
  const row = () => refresh.state([checkout]).repos[0];
  for (let tries = 0; !(row().prs && row().branches) && tries < 300; tries++) await setTimeout(20);
  await refresh.sessionList([checkout]);
  const key = slug(checkout);
  return { state, source, runner, refresh, checkout, key, commit, oid, row,
    contains: (head: string, main: string) => run(remote, 'merge-base', head, main).trim() === main,
    press: () => runner.start(checkout, row().prs!),
    finished: async () => {
      for (let tries = 0; runner.state(key) && tries < 1500; tries++) await setTimeout(10);
      assert.equal(runner.state(key), undefined);
    } };
}

test('Merge ready never decides on data from before a check poll under way', async t => {
  const { state, refresh, checkout, press, finished, row } = await readyRun(t);
  // One job passed and the next has no check yet, but its run is unfinished.
  state.unfinished = 1;
  state.waits = async () => {
    state.waits = async () => {};
    const { promise, resolve: answer } = Promise.withResolvers<void>();
    state.polled = () => promise;
    await refresh.reconcile([checkout]);
    assert.equal(state.polls, 1);
    state.checks = 'fail';
    state.unfinished = 0;
    void setTimeout(50).then(() => answer());
  };
  press();
  await finished();
  assert.deepEqual(state.merged, []);
  assert.equal(row().mergeStopped?.error, 'checks failing');
});

test('the activity log tells which commit an update just replaced', async t => {
  const { state, source, checkout } = await readyRun(t);
  await source.log(checkout, { kind: 'update', via: 'github', branch: 'issue/1-edit', pr: 5, head: 'old', commit: 'new' });
  const replaced = () => ([[5, 'old'], [5, 'new'], [6, 'old']] as const).map(([number, head]) => source.replaced(checkout, number, head));
  assert.deepEqual(replaced(), [true, false, false]);
  state.now += 10 * 60_000;
  assert.deepEqual(replaced(), [false, false, false]);
});

test('Merge ready updates again when main moves right before the merge', async t => {
  const { state, commit, oid, contains, press, finished, row } = await readyRun(t);
  state.onRuns = async () => { state.onRuns = async () => {}; commit('main', oid('main')); };
  press();
  await finished();
  assert.equal(state.updates, 1);
  assert.equal(state.merged.length, 1);
  assert.ok(contains(state.merged[0].head, state.merged[0].main));
  assert.deepEqual(row().activity!.map(line => [line.kind, line.via]), [['merge', 'merge-ready'], ['update', 'github']]);
});

test('Stop also counts while the merge waits for its turn', async t => {
  const { state, source, runner, key, checkout, press, finished, row } = await readyRun(t);
  state.onRuns = async () => {
    void source.serial(key, async () => { await setTimeout(50); runner.stop(checkout); });
  };
  press();
  await finished();
  assert.deepEqual([state.merged, row().mergeStopped], [[], undefined]);
});

test('a batch is ordered from a new snapshot and the files on the default branch', async t => {
  const { root, path } = await repository(t);
  const checkout = { ...repo, folder: 'checkout' };
  let reads = 0, fail = false;
  const links = new Map([[3, { blocked: true, parts: false }]]);
  class Fake extends GitHub {
    override async snapshot() {
      reads++;
      if (fail) throw Error('Unavailable');
      return { ...initial, defaultBranch: 'main', pending: [], issues: [{ number: 3, title: 'Update', labels: [] }], prs: [],
        issueBodies: new Map([[3, 'See a.txt']]), issueLinks: links } as never;
    }
    override async readComments() {}
  }
  const refresh = new Refresh(root, new Fake(() => async () => { throw Error('unexpected command'); }), Date.now, undefined, async () => {});
  t.after(() => refresh.close());
  await refresh.reconcile([checkout]);
  await refresh.refresh(slug(checkout));
  const before = reads;
  // Only committed files on main count.
  await writeFile(join(path, 'new.txt'), '');
  assert.deepEqual(await refresh.batchInput(checkout), { issues: [{ number: 3, title: 'Update', text: 'Update\nSee a.txt' }], prs: new Set(),
    links, tracked: ['a.txt', 'gone.txt', 'half.txt'] });
  assert.ok(reads > before);
  fail = true;
  assert.equal(await refresh.batchInput(checkout), undefined);
});

test('a pull request that leaves the open list is read to tell merged from closed', async t => {
  const prs = (...numbers: number[]) => numbers.map(number => ({ number, branch: number === 7 ? 'topic' : `issue/${number + 5}-x`,
    closes: number === 7 ? ['https://github.com/example/repo/issues/9', 'https://github.com/other/repo/issues/9'] : [], fork: false }));
  let open = prs(5, 6, 7), now = 9000;
  const reads: number[] = [];
  let failing = false;
  const answers: Record<number, { open: boolean; commit?: string; closedAt?: number }> = {
    5: { open: false, commit: 'landed', closedAt: 4000 }, 6: { open: true }, 7: { open: false, closedAt: 3000 } };
  class Fake extends GitHub {
    override async snapshot() { return { ...initial, pending: [], prs: open } as never; }
    override async pull(_repo: unknown, number: number) {
      reads.push(number);
      if (failing) throw Error('Unavailable');
      return { head: 'a', base: 'main', fork: false, labels: [], ...answers[number] } as never;
    }
  }
  const refresh = new Refresh('.', new Fake(() => async () => { throw Error('unexpected command'); }), () => now,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }), async () => {});
  t.after(() => refresh.close());
  const closed = () => [...(refresh as never as { remotes: Map<string, { closed: Map<number, unknown> }> })
    .remotes.get(slug(repo))!.closed];
  await refresh.reconcile([repo]); await setImmediate();
  // The first snapshot has no predecessor.
  assert.deepEqual(reads, []);
  open = prs();
  failing = true;
  await refresh.refresh(slug(repo));
  assert.deepEqual(closed(), []);
  failing = false;
  await refresh.refresh(slug(repo));
  assert.deepEqual(closed(), [
    [10, { pr: 5, branch: 'issue/10-x', merged: true, at: 4000 }], [9, { pr: 7, branch: 'topic', merged: false, at: 3000 }]]);
  await refresh.refresh(slug(repo));
  // A failed read is tried again; once read, a pull request is not read again. One still open is, for five minutes.
  assert.deepEqual(reads, [5, 6, 7, 5, 6, 7, 6]);
  now += 300_000;
  await refresh.refresh(slug(repo));
  await refresh.refresh(slug(repo));
  assert.deepEqual(reads.slice(7), [6]);
});

/** A repository where PR #5 of issue #4 merges, and GitHub's list keeps showing the issue. */
async function merging(t: TestContext) {
  const issue = { number: 4, title: 'Map', url: 'https://github.com/example/repo/issues/4', labels: [], assignees: [] };
  const world = { now: 1_000_000, merged: false, open: true, listed: true, fraction: 1, full: 0, asked: 0,
    error: undefined as Error | undefined, pullFails: false, pullOpen: false, others: [] as typeof issue[] };
  class Fake extends GitHub {
    override async snapshot() {
      world.full++;
      return { ...initial, pending: [], issues: world.listed ? [issue, ...world.others] : [],
        prs: world.merged ? [] : [{ number: 5, branch: 'issue/4-map', closes: world.others.map(({ url }) => url), labels: [], fork: false }] } as never;
    }
    override fraction() { return world.fraction; }
    override async pull() {
      if (world.pullFails) throw Error('offline');
      return { open: world.pullOpen, head: 'tip', base: 'main', fork: false, labels: [], ...!world.pullOpen && { commit: 'landed', closedAt: world.now } } as never;
    }
    override async isOpen(_repo: unknown, _name: string, number: number) {
      world.asked++;
      if (world.error) throw world.error;
      return number === issue.number ? world.open : true;
    }
    override async finished() { return []; }
    override async readComments() {}
    override async viewer() { return 'me'; }
  }
  const refresh = new Refresh('.', new Fake(() => async () => ({ stdout: JSON.stringify([issue]), stderr: '', exitCode: 0 })), () => world.now,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }), async () => {},
    () => async () => ({ stdout: JSON.stringify([issue]), stderr: '', exitCode: 0 }));
  t.after(() => refresh.close());
  await refresh.reconcile([repo]); await setImmediate();
  return { world, refresh,
    shown: () => refresh.state([repo]).repos[0].issues!.map(({ number }) => number),
    read: () => refresh.refresh(slug(repo)),
    tick: async (ms = 30_000) => { world.now += ms; await refresh.reconcile([repo]); await setImmediate(); } };
}

test('a closed issue that the open list still holds after its merge is left out', async t => {
  const { world, refresh, shown, read, tick } = await merging(t);
  assert.deepEqual([shown(), world.asked], [[4], 0]);
  world.merged = true; world.open = false;
  await read();
  assert.deepEqual([shown(), world.asked], [[], 1]);
  assert.deepEqual(await refresh.search(repo, 'map'), []);
  // Nothing is left to poll for, and the list stays wrong past the five minutes.
  await tick(); await tick(300_000);
  assert.deepEqual([world.full, world.asked], [2, 1]);
  await read(); await read();
  assert.deepEqual([shown(), world.asked], [[], 3]);
  // Reopened.
  world.open = true;
  await read();
  assert.deepEqual([shown(), world.asked], [[4], 4]);
  await read();
  assert.equal(world.asked, 4);
});

test('an issue closed after its merge is noticed by the poll, one left open stays without more reads', async t => {
  const { world, shown, read, tick } = await merging(t);
  world.merged = true;
  await read();
  await tick();
  assert.deepEqual([shown(), world.full, world.asked], [[4], 2, 2]);
  world.fraction = .04;
  await tick(60_000);
  assert.equal(world.asked, 2);
  world.fraction = .19;
  await tick(); await tick();
  assert.equal(world.asked, 3);
  world.fraction = 1;
  world.open = false;
  await tick();
  assert.deepEqual([shown(), world.full], [[], 3]);
});

test('an issue left open by its merge stays listed and is not asked for forever', async t => {
  const { world, shown, read, tick } = await merging(t);
  world.merged = true;
  await read();
  await tick(300_000);
  const { asked, full } = world;
  await tick(); await tick();
  assert.deepEqual([shown(), world.asked, world.full], [[4], asked, full]);
});

test('a failed read of the merge or its issue is tried again at the next poll', async t => {
  const { world, shown, read, tick } = await merging(t);
  world.merged = true; world.open = false; world.pullFails = true;
  await read();
  assert.deepEqual([shown(), world.asked], [[4], 0]);
  world.pullFails = false; world.error = Error('offline');
  await tick();
  assert.deepEqual([shown(), world.asked, world.full], [[4], 1, 2]);
  // Offline longer than the five minutes, and then a server error.
  await tick(300_000);
  world.error = new RequestFailed(502, '');
  await tick();
  world.error = undefined;
  await tick();
  assert.deepEqual([shown(), world.full], [[], 3]);
  // The last answer counts while it can't be read.
  world.error = Error('offline');
  await read();
  assert.deepEqual(shown(), []);
});

test('a reopened issue is shown again although its first check fails', async t => {
  const { world, refresh, shown, read, tick } = await merging(t);
  world.merged = true; world.open = false;
  await read();
  // Reopened while the list never dropped it.
  world.open = true; world.error = Error('offline');
  await read();
  assert.deepEqual(shown(), []);
  world.error = undefined;
  await tick();
  assert.deepEqual(shown(), [4]);
  // Closed, dropped from the list and reopened.
  world.open = false;
  await read();
  world.listed = false;
  await read();
  world.listed = world.open = true;
  assert.equal((await refresh.search(repo, 'map')).length, 1);
  world.error = Error('offline');
  await read();
  assert.deepEqual(shown(), [4]);
});

test('asking for another issue of the merge keeps what is known of a hidden one', async t => {
  const { world, shown, read, tick } = await merging(t);
  world.others = [{ number: 6, title: 'Legend', url: 'https://github.com/example/repo/issues/6', labels: [], assignees: [] }];
  await read();
  world.merged = true; world.open = false;
  await read();
  assert.deepEqual([shown(), world.asked], [[6], 2]);
  await tick();
  assert.deepEqual([shown(), world.asked], [[6], 3]);
  world.error = Error('offline');
  await read();
  assert.deepEqual(shown(), [6]);
});

test('a merged pull request that still reads as open is read again at the next poll', async t => {
  const { world, shown, read, tick } = await merging(t);
  world.merged = world.pullOpen = true; world.open = false;
  await read();
  assert.deepEqual([shown(), world.asked], [[4], 0]);
  world.pullOpen = false;
  await tick();
  assert.deepEqual([shown(), world.full], [[], 3]);
});

test('an issue GitHub refuses to show is given up after five minutes', async t => {
  const { world, shown, read, tick } = await merging(t);
  world.merged = true; world.error = new RequestFailed(404, 'Not Found');
  await read();
  await tick(300_000);
  const { asked } = world;
  await tick();
  assert.deepEqual([shown(), world.asked], [[4], asked]);
});

test('finished tasks and what issues wait for come with the snapshot and survive a failed read', async t => {
  let fail = false, fraction = 1, blocker = true;
  const reads: number[] = [];
  const known = new Map([[3, { blocked: true, parts: false }], [4, { blocked: false, parts: false }]]);
  const issue = (number: number) => ({ number, title: `Issue ${number}`, labels: [], assignees: ['me'] });
  class Fake extends GitHub {
    override async snapshot() {
      return { ...initial, pending: [], issues: [issue(3), ...blocker ? [issue(4)] : []], issueLinks: known } as never;
    }
    override async finished() {
      if (fail) throw Error('Unavailable');
      return [{ number: 1, title: 'Done', url: 'u', at: 5 }];
    }
    override async linked(_repo: unknown, number: number) { reads.push(number); return [{ repo: 'example/repo', number: 4, open: true }]; }
    override async readComments() {}
    override async viewer() { return 'me'; }
    override fraction() { return fraction; }
  }
  const refresh = new Refresh('.', new Fake(() => async () => { throw Error('unexpected command'); }), Date.now,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: ['main'], revision: 'a', worktrees: [] }), async () => {});
  t.after(() => refresh.close());
  const state = () => refresh.state([repo]).repos[0];
  const waits = () => state().issues?.map(({ number, blockers, unsure }) => [number, blockers, unsure]);
  await refresh.reconcile([repo]);
  await refresh.refresh(slug(repo));
  await setImmediate();
  const link = { number: 4, why: 'link' };
  assert.deepEqual(waits(), [[3, [link], undefined], [4, [], undefined]]);
  assert.deepEqual(state().finished?.map(task => task.number), [1]);
  // Whose issues they are matters without any pull request.
  assert.equal(state().viewer, 'me');
  fail = true;
  const before = reads.length;
  fraction = .04;
  await refresh.refresh(slug(repo));
  await setImmediate();
  assert.equal(reads.length, before);
  assert.deepEqual(waits(), [[3, [link], undefined], [4, [], undefined]]);
  assert.deepEqual([state().finished?.length, state().stale], [1, false]);
  // The issue it waited for is done.
  blocker = false;
  known.set(3, { blocked: false, parts: false });
  await refresh.refresh(slug(repo));
  assert.deepEqual(waits(), [[3, [], undefined]]);
});

test('the Merge button never merges a commit without the newest main', async t => {
  const { state, runner, checkout, commit, oid, contains, row, finished } = await readyRun(t);
  const [{ head }] = row().prs!;
  // Main moves after the last scan.
  commit('main', oid('main'));
  assert.equal((await runner.press(checkout, 5, head!)).updated, true);
  await finished();
  assert.equal(state.updates, 1);
  assert.ok(contains(state.merged[0].head, state.merged[0].main));
  assert.notEqual(state.merged[0].head, head);
});

test('a held update reaches the activity log once', async t => {
  const { source, checkout, oid, row } = await readyRun(t);
  const line = { branch: 'issue/1-edit', pr: 5, head: oid('issue/1-edit'), error: 'its agent is working' };
  await source.held(checkout, line);
  await source.held(checkout, line);
  assert.deepEqual(row().activity!.map(entry => [entry.kind, entry.via, entry.error]), [['held', 'update', line.error]]);
});
