import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inboxItems } from '../server/inbox.ts';
import { sampleSessions, sampleSnapshot } from '../server/sample.ts';

const now = Date.UTC(2030, 0, 1);

test('producers build each kind and drop gone causes', () => {
  const repos = sampleSnapshot(now);
  const items = inboxItems({ repos, sessions: sampleSessions(now) });
  assert.deepEqual(items.map(item => item.kind),
    ['conflict', 'agent-waiting', 'agent-review', 'agent-review', 'pr-ready', 'ci-failing']);
  assert.deepEqual(items.map(item => item.since), [...items.map(item => item.since)].sort((a, b) => b - a));
  const [, , , , pr, ci] = items;
  assert.deepEqual(pr.action, { type: 'merge', folder: 'garden', number: 8, head: 'sample-8' });
  assert.equal(pr.title, 'Add the watering schedule');
  assert.deepEqual([ci.id, ci.repo, ci.title], ['ci-failing:atlas:1', 'atlas', 'Tests failed on main']);
  const [atlas, garden] = repos;
  atlas.runs!.push({ ...atlas.runs![0], id: 9, state: 'pass', createdAt: new Date(now).toISOString() });
  garden.prs![0].labels = ['merge:auto'];
  atlas.flights!.conflicts = [];
  assert.deepEqual(inboxItems({ repos, sessions: [] }), []);
});

test('a sample agent starts waiting every other half minute', () => {
  const waiting = (at: number) => inboxItems({ repos: [], sessions: sampleSessions(at) })
    .filter(item => item.id === 'agent-waiting:claude:sample-6').length;
  assert.deepEqual([waiting(now), waiting(now + 30000), waiting(now + 60000)], [0, 1, 0]);
});

test('conflict appears once and clears, with one fix for each applicable open issue', () => {
  const [repo] = sampleSnapshot(now);
  const conflicts = () => inboxItems({ repos: [repo] }).filter(item => item.kind === 'conflict');
  const [item] = conflicts();
  assert.equal(conflicts().length, 1);
  assert.equal(item.title, 'issue/2-coastline and issue/12-map-export conflict in src/atlas/map.py');
  assert.deepEqual(item.action, { type: 'conflict', folder: 'atlas', conflict: repo.flights!.conflicts[0], issues: [2] });
  repo.issues!.push({ ...repo.issues![0], number: 12 });
  assert.deepEqual(conflicts()[0].action, { ...item.action, issues: [2, 12] });
  repo.issues = [];
  assert.deepEqual(conflicts()[0].action, { ...item.action, issues: [] });
  repo.flights!.conflicts = [];
  assert.deepEqual(conflicts(), []);
});
