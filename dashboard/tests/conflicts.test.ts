import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compare, localGit } from '../server/conflicts.ts';
import { overlaps, scan } from '../server/flights.ts';
import { inboxItems } from '../server/inbox.ts';
import { parseIssues, parsePrs } from '../../plugins/gh-status/hooks/gh.ts';
import { identify, repository, run } from './repository.ts';

const tip = (path: string, name: string) => ({ name, oid: run(path, 'rev-parse', name).trim() });

async function branch(path: string, name: string, files: Record<string, string>) {
  run(path, 'checkout', '-qb', name, 'main');
  for (const [file, text] of Object.entries(files)) await writeFile(join(path, file), text);
  run(path, 'add', '.');
  run(path, 'commit', '-qm', name);
  return tip(path, name);
}

test('overlap can merge cleanly, skip disjoint pairs and check each shared pair once', async t => {
  const { path } = await repository(t);
  const text = 'one\ntwo\nthree\nfour\nfive\n';
  await writeFile(join(path, 'a.txt'), text);
  run(path, 'commit', '-qam', 'base');
  const tips = [
    await branch(path, 'first', { 'a.txt': text.replace('one', '1'), 'gone.txt': 'same' }),
    await branch(path, 'second', { 'a.txt': text.replace('five', '5'), 'gone.txt': 'same' }),
    await branch(path, 'third', { 'half.txt': 'other' }),
  ];
  const merges: string[][] = [];
  const local = localGit(path);
  const result = await compare((args, objects) => {
    if (args[0] === 'merge-tree') merges.push(args.slice(-2));
    return local(args, objects);
  }, tip(path, 'main'), tips, 1000);
  assert.deepEqual(result.shared, ['a.txt', 'gone.txt'].map(path => ({ path, branches: ['first', 'second'] })));
  assert.deepEqual(result.conflicts, []);
  assert.equal(merges.length, 4);
  assert.deepEqual(merges.filter(([left]) => left !== tip(path, 'main').oid), [[tips[0].oid, tips[1].oid]]);
});

test('pair and main conflicts leave refs, objects, index and dirty files alone', async t => {
  const { path } = await repository(t);
  const file = 'café map.txt';
  const one = await branch(path, 'one', { [file]: 'one', 'a.txt': 'first' });
  const two = await branch(path, 'two', { [file]: 'two' });
  run(path, 'checkout', '-q', 'main');
  await writeFile(join(path, 'a.txt'), 'main');
  run(path, 'commit', '-qam', 'main moves');
  await writeFile(join(path, 'half.txt'), 'staged');
  run(path, 'add', '.');
  await writeFile(join(path, 'half.txt'), 'unstaged');
  const before = () => [run(path, 'show-ref'), run(path, 'count-objects', '-v'), run(path, 'ls-files', '-s')];
  const saved = before();
  const main = tip(path, 'main');
  const result = await compare(localGit(path), main, [one, two], 2000);
  assert.deepEqual(result.conflicts, [
    { branches: ['main', 'one'], files: ['a.txt'], since: 2000 },
    { branches: ['one', 'two'], files: [file], since: 2000 },
  ]);
  assert.deepEqual(before(), saved);
  assert.equal(await readFile(join(path, 'half.txt'), 'utf8'), 'unstaged');
  await assert.rejects(compare(localGit(path), main, [{ ...one, oid: '0'.repeat(40) }], 3000));
});

test('issue paths in flight are exact, exist in the repo and exclude the issue’s own branch', async t => {
  const { path } = await repository(t);
  await writeFile(join(path, 'café map.txt'), 'before');
  run(path, 'add', '.');
  run(path, 'commit', '-qm', 'base');
  await branch(path, 'issue/1-map', { 'a.txt': 'one', 'café map.txt': 'after', 'new.txt': 'draft' });
  const issues = parseIssues(JSON.stringify([{ number: 1, title: 'a.txt' }, { number: 2, title: 'Fix a.txt.' },
    { number: 3, title: 'dir/a.txt and a.txt.bak, new.txt, extra.txt' }]));
  const data = { issues, prs: [], issueBodies: new Map([[2, 'Open `café map.txt` and (./a.txt).']]) };
  const result = await scan(localGit(path), data, undefined, 2000);
  assert.deepEqual([...result.warnings], [[2, ['a.txt', 'café map.txt'].map(path => ({ path, branches: ['issue/1-map'] }))]]);
  assert.equal(overlaps(data, result.flights, new Set()).size, 0);
});

test('fetch missing heads only on remote refresh, keep fork names separate and leave refs unchanged', async t => {
  const { root, path, remote } = await repository(t);
  const other = join(root, 'publisher');
  run(root, 'clone', '-q', remote, other);
  await identify(other);
  await branch(other, 'issue/1-map', { 'a.txt': 'remote' });
  run(other, 'push', '-q', 'origin', 'HEAD');
  const fork = await branch(other, 'fork', { 'a.txt': 'fork' });
  run(other, 'push', '-q', 'origin', 'HEAD:refs/pull/8/head');
  const issues = parseIssues(JSON.stringify([{ number: 1, url: 'one' }, { number: 2, url: 'two' }]));
  const data = { issues, prs: parsePrs(JSON.stringify([{ isCrossRepository: true, headRefName: 'issue/1-map',
    headRefOid: fork.oid, number: 8, closingIssuesReferences: [{ url: 'two' }] }])) };
  const before = run(path, 'show-ref');
  const local = localGit(path);
  const result = await scan(local, data, undefined, 1000, undefined, () => {});
  assert.equal(run(path, 'show-ref'), before);
  assert.deepEqual(result.flights.branches.map(b => b.issue), [1, 2]);
  assert.deepEqual(result.flights.conflicts[0].files, ['a.txt']);
  const again = await scan((args, objects) => {
    assert.ok(!['fetch', 'ls-remote'].includes(args[0]));
    return local(args, objects);
  }, data, result.remote, 2000, result.flights);
  assert.deepEqual(again.flights, result.flights);
});

test('an origin-only squash merge leaves history, not a conflict or overlap warning, until new work appears', async t => {
  const { path } = await repository(t);
  const name = 'issue/1-map';
  const { oid } = await branch(path, name, { 'a.txt': 'old' });
  run(path, 'push', '-q', 'origin', name);
  run(path, 'checkout', '-q', 'main');
  run(path, 'merge', '--squash', name);
  run(path, 'commit', '-qm', 'squashed');
  run(path, 'branch', '-D', name);
  await writeFile(join(path, 'a.txt'), 'later');
  run(path, 'commit', '-qam', 'change again');
  const data = { defaultBranch: 'main', issues: parseIssues('[{"number":2,"title":"a.txt"}]'), prs: [] };
  const local = localGit(path);
  const available = () => {};
  let calls = 0;
  const landed = async (branch: string, head: string, base: string) => {
    calls++;
    assert.deepEqual([branch, head, base], [name, oid, 'main']);
    return 7;
  };
  const result = await scan(local, data, undefined, 1000, undefined, available, landed);
  assert.equal(result.flights.landed?.[0].pr, 7);
  assert.equal(result.flights.landed?.[0].local, false);
  assert.deepEqual(result.flights.landed?.[0].conflicts[0].files, ['a.txt']);
  assert.deepEqual(result.flights.branches, []);
  assert.equal(result.warnings.size, 0);
  const alerts = (flights: typeof result.flights) => inboxItems({ repos: [{ folder: 'r', host: 'github.com', owner: 'o', name: 'r', flights }] });
  assert.deepEqual(alerts(result.flights), []);
  const again = await scan(local, data, result.remote, 2000, result.flights, undefined, landed);
  assert.equal(again.flights.landed?.[0].pr, 7);
  const open = { ...data, prs: parsePrs(JSON.stringify([{ number: 8, headRefName: name, headRefOid: oid }])) };
  assert.equal(alerts((await scan(local, open, result.remote, 3000, result.flights, available, landed)).flights).length, 1);
  const failed = await scan(local, data, undefined, 4000, undefined, available, async () => { throw Error('unavailable'); });
  assert.equal(alerts(failed.flights).length, 1);
  run(path, 'checkout', '-qb', name, oid);
  await writeFile(join(path, 'a.txt'), 'fresh');
  run(path, 'commit', '-qam', 'new work');
  const moved = await scan(local, data, result.remote, 5000, result.flights, undefined, landed);
  assert.equal(alerts(moved.flights).length, 1);
  assert.equal(calls, 1);
});

test('an unpushed resolution cannot clear the conflict on a published PR', async t => {
  const { path } = await repository(t);
  const name = 'issue/1-map';
  const published = await branch(path, name, { 'a.txt': 'pr' });
  run(path, 'push', '-q', 'origin', name);
  run(path, 'checkout', '-q', 'main');
  await writeFile(join(path, 'a.txt'), 'main');
  run(path, 'commit', '-qam', 'main moves');
  run(path, 'checkout', '-q', name);
  run(path, 'merge', '-q', '-X', 'ours', 'main', '-m', 'resolve locally');
  const check = (headRefOid: string) => scan(localGit(path), {
    issues: parseIssues('[{"number":1}]'),
    prs: parsePrs(JSON.stringify([{ number: 2, headRefName: name, headRefOid }])),
  }, undefined, 1000, undefined, () => {});
  const before = (await check(published.oid)).flights;
  assert.deepEqual(before.conflicts, [{ branches: ['main', 'origin/' + name], files: ['a.txt'], since: 1000 }]);
  assert.equal(before.branches.length, 2);
  run(path, 'push', '-q', 'origin', name);
  const after = (await check(tip(path, name).oid)).flights;
  assert.deepEqual(after.conflicts, []);
  assert.deepEqual(after.branches.map(b => b.name), [name]);
});
