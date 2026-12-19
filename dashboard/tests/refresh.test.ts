import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { resolve } from 'node:path';
import { GitHub, slug } from '../server/github.ts';
import { Refresh } from '../server/refresh.ts';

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

test('unchanged issue timestamps reuse model comments while local hints are refreshed', async t => {
  let updatedAt = 'first';
  const calls: number[] = [];
  let enrichments = 0;
  class Fake extends GitHub {
    override async snapshot() {
      return { ...initial, pending: [], issues: [1, 2].map(number => ({ number, labels: [], assignees: [],
        title: 'issue', url: '', updatedAt: number === 1 ? updatedAt : 'fixed' })) } as never;
    }
    override async modelComments(_repo: typeof repo, number: number) { calls.push(number); return []; }
  }
  const refresh = new Refresh('.', new Fake(() => async () => { throw Error('unexpected command'); }), Date.now,
    async () => ({ branch: 'main', ahead: 0, behind: 0, dirty: 0, branches: [], revision: 'a', worktrees: [] }),
    async () => { enrichments++; });
  t.after(() => refresh.close());
  await refresh.reconcile([repo]); await setImmediate();
  await refresh.refresh(slug(repo));
  assert.deepEqual(calls, [1, 2]);
  updatedAt = 'second';
  await refresh.refresh(slug(repo));
  assert.deepEqual(calls, [1, 2, 1]);
  assert.equal(enrichments, 3);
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
