import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Context = { after: (callback: () => Promise<void>) => void };
export const run = (path: string, ...args: string[]) => execFileSync('git', args, { cwd: path, encoding: 'utf8', stdio: 'pipe' });

export async function identify(path: string) {
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'],
    ['core.autocrlf', 'false'], ['core.hooksPath', '.git/hooks']]) run(path, 'config', key, value);
}

/** A checkout of main that follows a bare remote, with `a.txt`, `gone.txt` and `half.txt` committed. */
export async function repository(t: Context) {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-git-'));
  // Windows keeps the folder busy while a git process of the test still ends.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const remote = join(root, 'remote.git'), path = join(root, 'checkout');
  run(root, 'init', '-q', '--bare', '-b', 'main', remote);
  run(root, 'clone', '-q', remote, path);
  await identify(path);
  run(path, 'checkout', '-q', '-b', 'main');
  for (const name of ['a.txt', 'gone.txt', 'half.txt']) await writeFile(join(path, name), `${name}\n`);
  run(path, 'add', '.');
  run(path, 'commit', '-q', '-m', 'start');
  run(path, 'push', '-q', '-u', 'origin', 'main');
  return { root, remote, path };
}
