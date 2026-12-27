import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { changes, commit, isSecret, pull, push, Refused } from '../server/git.ts';
import { identify, repository, run } from './repository.ts';

const head = (path: string, ref = 'HEAD') => run(path, 'rev-parse', ref).trim();
const names = (path: string, args: string[]) => run(path, ...args).split('\0').filter(Boolean).sort();
const request = (path: string, files: string[], message = 'change', secrets: string[] = []) =>
  ({ head: head(path), files, message, secrets });

test('commits only ticked files', async t => {
  const { path } = await repository(t);
  await writeFile(join(path, 'a.txt'), 'changed\n');
  await unlink(join(path, 'gone.txt'));
  await writeFile(join(path, 'half.txt'), 'staged\n');
  run(path, 'add', 'half.txt');
  await writeFile(join(path, 'half.txt'), 'worktree\n');
  await writeFile(join(path, 'staged.txt'), 'staged\n');
  run(path, 'add', 'staged.txt');
  await writeFile(join(path, '-né w.txt'), 'new\n');
  await writeFile(join(path, 'left.txt'), 'left\n');

  const listed = await changes(path, 'checkout');
  assert.deepEqual(listed.files.map(file => [file.path, file.state]).sort(), [['-né w.txt', 'untracked'],
    ['a.txt', 'modified'], ['gone.txt', 'deleted'], ['half.txt', 'modified'], ['left.txt', 'untracked'],
    ['staged.txt', 'added']]);
  assert.match(listed.files.find(file => file.path === 'a.txt')!.diff, /\+changed/);
  assert.equal(listed.files.find(file => file.path === '-né w.txt')!.diff, '+new');

  const result = await commit(path, 'checkout', request(path, ['a.txt', 'gone.txt', 'half.txt', '-né w.txt']));
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(names(path, ['show', '--name-only', '--format=', '-z', 'HEAD']),
    ['-né w.txt', 'a.txt', 'gone.txt', 'half.txt']);
  assert.equal(run(path, 'show', 'HEAD:half.txt'), 'worktree\n');
  assert.deepEqual(names(path, ['diff', '--cached', '--name-only', '-z']), ['staged.txt']);
  assert.deepEqual(names(path, ['ls-files', '-o', '-z']), ['left.txt']);
});

test('message goes through a file', async t => {
  const { path } = await repository(t);
  await writeFile(join(path, 'a.txt'), 'changed\n');
  const message = '# Say "it" $(echo no) `x` é\n\n  indented & ; | %PATH%\n';
  assert.equal((await commit(path, 'checkout', request(path, ['a.txt'], message))).ok, true);
  assert.equal(run(path, 'cat-file', 'commit', 'HEAD').split('\n\n').slice(1).join('\n\n'), message);
});

test('secret files need confirmation', async t => {
  for (const name of ['.env', 'web/.env.local', 'a.pem', 'b.key', 'id_ed25519']) assert.equal(isSecret(name), true, name);
  for (const name of ['env.ts', 'keys.md', 'a.pem.txt']) assert.equal(isSecret(name), false, name);
  const { path } = await repository(t);
  await writeFile(join(path, '.env'), 'made-up\n');
  assert.equal((await changes(path, 'checkout')).files[0].secret, true);
  await assert.rejects(commit(path, 'checkout', request(path, ['.env'])), /may hold a secret/);
  await assert.rejects(commit(path, 'checkout', request(path, [], 'x')), /No files/);
  await assert.rejects(commit(path, 'checkout', request(path, ['.env'], '  \n', ['.env'])), /message is empty/);
  await assert.rejects(commit(path, 'checkout', request(path, ['a.txt'])), /no changes any more/);
  assert.equal((await commit(path, 'checkout', request(path, ['.env'], 'x', ['.env']))).ok, true);
});

test('a failing commit hook leaves new files untracked and says why', async t => {
  const { path } = await repository(t);
  const hook = join(path, '.git', 'hooks', 'pre-commit');
  await writeFile(hook, '#!/bin/sh\necho "no commits today" >&2\nexit 1\n');
  await chmod(hook, 0o755);
  await writeFile(join(path, 'new.txt'), 'new\n');
  const result = await commit(path, 'checkout', request(path, ['new.txt']));
  assert.equal(result.ok, false);
  assert.match(result.message, /no commits today/);
  assert.deepEqual(names(path, ['ls-files', '-o', '-z']), ['new.txt']);
});

test('a commit that is stopped in its hook says what may be left behind', async t => {
  const { path } = await repository(t);
  const before = head(path);
  const hook = join(path, '.git', 'hooks', 'pre-commit');
  await writeFile(hook, '#!/bin/sh\nsleep 20\n');
  await chmod(hook, 0o755);
  await writeFile(join(path, 'a.txt'), 'changed\n');
  const result = await commit(path, 'checkout', request(path, ['a.txt']), 2000);
  assert.equal(result.ok, false);
  assert.match(result.message, /probably in a hook.*index\.lock/);
  assert.equal(head(path), before);
});

test('an untracked symlink is never followed', async t => {
  const { root, path } = await repository(t);
  await writeFile(join(root, 'outside.txt'), 'outside content\n');
  try { await symlink(join(root, 'outside.txt'), join(path, 'link')); }
  catch { t.skip('No right to create symlinks'); return; }
  const [file] = (await changes(path, 'checkout')).files;
  assert.match(file.diff, /^link to /);
  assert.doesNotMatch(file.diff, /outside content/);
});

test('only main that tracks origin/main is offered', async t => {
  const { path } = await repository(t);
  run(path, 'checkout', '-q', '-b', 'topic');
  await assert.rejects(changes(path, 'checkout'), /checkout is on topic, not main/);
  run(path, 'checkout', '-q', 'main');
  run(path, 'branch', '--unset-upstream');
  await assert.rejects(changes(path, 'checkout'), /does not track origin\/main/);
});

test('stale head refused', async t => {
  const { path } = await repository(t);
  const stale = head(path);
  run(path, 'commit', '-q', '--allow-empty', '-m', 'meanwhile');
  await writeFile(join(path, 'a.txt'), 'changed\n');
  await assert.rejects(commit(path, 'checkout', { ...request(path, ['a.txt']), head: stale }), Refused);
  await assert.rejects(push(path, 'checkout', { head: stale }), /main moved/);
});

test('refuses push after main diverged', async t => {
  const { root, remote, path } = await repository(t);
  const other = join(root, 'other');
  run(root, 'clone', '-q', remote, other);
  await identify(other);
  run(other, 'commit', '-q', '--allow-empty', '-m', 'theirs');
  run(other, 'push', '-q');
  const theirs = head(remote, 'main');
  run(path, 'commit', '-q', '--allow-empty', '-m', 'ours');
  const result = await push(path, 'checkout', { head: head(path) });
  assert.equal(result.ok, false);
  assert.match(result.message, /diverged from origin\/main \(1 local, 1 remote commits\)/);
  assert.equal(head(remote, 'main'), theirs);
});

test('shows the remote\'s reason', async t => {
  const { remote, path } = await repository(t);
  assert.deepEqual(await push(path, 'checkout', { head: head(path) }), { ok: false, message: 'Nothing to push' });
  run(path, 'commit', '-q', '--allow-empty', '-m', 'ours');
  const hook = join(remote, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\necho "protected branch" >&2\nexit 1\n');
  await chmod(hook, 0o755);
  run(remote, 'config', 'core.hooksPath', 'hooks');
  const rejected = await push(path, 'checkout', { head: head(path) });
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /protected branch/);
  await unlink(hook);
  assert.deepEqual(await push(path, 'checkout', { head: head(path) }),
    { ok: true, message: 'Pushed 1 commit to origin/main' });
  assert.equal(head(remote, 'main'), head(path));
  assert.equal(await readFile(join(path, 'a.txt'), 'utf8'), 'a.txt\n');
});

test('pull only moves main forward and keeps local changes', async t => {
  const { root, remote, path } = await repository(t);
  const other = join(root, 'other');
  run(root, 'clone', '-q', '-c', 'core.autocrlf=false', remote, other);
  await identify(other);
  const publish = async (text: string) => {
    await writeFile(join(other, 'a.txt'), text);
    run(other, 'commit', '-qam', text);
    run(other, 'push', '-q');
  };
  const before = head(path);
  await publish('new');
  await writeFile(join(path, 'half.txt'), 'mine');
  assert.deepEqual(await pull(path, 'checkout'), { before: before.slice(0, 7), after: head(other).slice(0, 7) });
  assert.deepEqual([await readFile(join(path, 'a.txt'), 'utf8'), await readFile(join(path, 'half.txt'), 'utf8')], ['new', 'mine']);
  // A local commit beside a new one on origin is never merged or rebased.
  await publish('newer');
  run(path, 'commit', '-qam', 'local');
  const local = head(path);
  await assert.rejects(pull(path, 'checkout'), Refused);
  assert.equal(head(path), local);
  run(path, 'checkout', '-q', '-b', 'topic');
  await assert.rejects(pull(path, 'checkout'), /checkout is on topic, not main/);
});
