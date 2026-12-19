import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compare, localGit } from '../server/conflicts.ts';
import { repository, run } from './repository.ts';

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
