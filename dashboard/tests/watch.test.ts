import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { RefWatch, NotesWatch } from '../server/watch.ts';

async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await setTimeout(20);
  assert.ok(check());
}

test('watches packed refs, nested refs, worktree heads and replacement directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-refs-'));
  const git = join(root, '.git');
  await mkdir(join(git, 'refs', 'heads', 'topic'), { recursive: true });
  await mkdir(join(git, 'refs', 'remotes', 'origin'), { recursive: true });
  await mkdir(join(git, 'worktrees', 'linked'), { recursive: true });
  let changes = 0;
  const watcher = new RefWatch(root, () => { changes++; });
  t.after(async () => { watcher.close(); await rm(root, { recursive: true, force: true }); });
  await watcher.reconcile();
  for (const file of ['HEAD', 'packed-refs', 'refs/heads/topic/new', 'refs/remotes/origin/main', 'worktrees/linked/HEAD']) {
    const previous = changes;
    await writeFile(join(git, file), 'test');
    await until(() => changes > previous);
    await setTimeout(30);
  }
  const heads = join(git, 'refs', 'heads', 'topic');
  await rename(heads, heads + '-old');
  await mkdir(heads);
  await watcher.reconcile();
  await setTimeout(100);
  const previous = changes;
  await writeFile(join(heads, 'new'), 'changed');
  await until(() => changes > previous);
});

test('a folder replaced while the watcher looks is watched by the end of the next call', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-refs-'));
  const heads = join(root, '.git', 'refs', 'heads');
  await mkdir(heads, { recursive: true });
  const watcher = new RefWatch(root, () => {});
  t.after(async () => { watcher.close(); await rm(root, { recursive: true, force: true }); });
  await watcher.reconcile();
  const inside = watcher as unknown as { look: () => Promise<void>; watchers: Map<string, { identity: string }> };
  const look = inside.look.bind(watcher);
  let next: Promise<void> | undefined;
  inside.look = async () => {
    await look();
    if (next) return;
    // The run has listed the folders by now, and is not over.
    renameSync(heads, heads + '-old');
    mkdirSync(heads);
    next = watcher.reconcile();
  };
  await watcher.reconcile();
  await next;
  const { dev, ino, birthtimeMs } = statSync(heads);
  assert.equal(inside.watchers.get(heads)!.identity, `${dev}:${ino}:${birthtimeMs}`);
});

test('notes are versioned, deduplicated and invalid notes are ignored', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-notes-'));
  const received: string[] = [];
  const watcher = new NotesWatch(root, repo => received.push(repo));
  t.after(async () => { watcher.close(); await rm(root, { recursive: true, force: true }); });
  await watcher.reconcile();
  const path = join(root, 'a'.repeat(64) + '.json');
  await writeFile(path, JSON.stringify({ v: 1, repo: 'github.com/Example/Repo', number: 4, kind: 'in-work' }));
  await until(() => received.length > 0);
  await watcher.reconcile();
  assert.deepEqual(received, ['github.com/example/repo']);
  await writeFile(path, '{"v":2}');
  await watcher.reconcile();
  assert.equal(received.length, 1);
});

test('phase notes are available after startup and removed when cleared', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-phases-'));
  const path = join(root, 'b'.repeat(64) + '.json');
  const watcher = new NotesWatch(root, () => {});
  t.after(async () => { watcher.close(); await rm(root, { recursive: true, force: true }); });
  await writeFile(path, JSON.stringify({ v: 1, repo: 'github.com/example/repo', number: 4, kind: 'code-review' }));
  await watcher.reconcile();
  assert.equal(watcher.notes()[0].kind, 'code-review');
  assert.ok(watcher.notes()[0].at > 0);
  await rm(path);
  await until(() => watcher.notes().length === 0);
});
