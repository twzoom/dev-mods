import { createHash } from 'node:crypto';
import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import { mkdir, readFile, readdir, writeFile, access, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';

async function fingerprint(root: string, shared: string): Promise<string> {
  const hash = createHash('sha256');
  async function visit(directory: string) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (['node_modules', 'dist'].includes(entry.name)) continue;
      const file = join(directory, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) {
        hash.update(relative(root, file) + '\0');
        hash.update(await readFile(file));
        hash.update('\0');
      }
    }
  }
  await visit(root);
  // The pages import gh-status's pure helpers.
  hash.update(await readFile(shared).catch(() => ''));
  return hash.digest('hex');
}

async function npm(web: string, args: string[]) {
  const result = await commandRunner(web, undefined, 600000)(['npm', ...args]);
  if (result.exitCode !== 0) throw new Error(`npm ${args.join(' ')} failed`);
}

export async function build(web: string, data: string, run = npm) {
  const directory = join(data, 'builds');
  await mkdir(directory, { recursive: true });
  const marker = join(directory, createHash('sha256').update(web).digest('hex') + '.txt');
  const current = await fingerprint(web, join(web, '..', '..', 'plugins', 'gh-status', 'hooks', 'gh.ts'));
  try {
    await access(join(web, 'dist', 'index.html'));
    if ((await readFile(marker, 'utf8')) === current) return;
  } catch { /* Missing output or marker requires a rebuild. */ }
  await rm(marker, { force: true });
  for (const args of [['ci'], ['run', 'build']]) {
    await run(web, args);
  }
  await writeFile(marker, current, 'utf8');
}
