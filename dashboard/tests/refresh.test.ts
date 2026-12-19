import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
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
