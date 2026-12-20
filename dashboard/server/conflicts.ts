import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Flights } from '../types.ts';
import { git, type GitResult } from './git.ts';

export type Tip = { name: string; oid: string; issue?: number };
type Run = (args: string[], objects?: string) => Promise<GitResult>;

export function localGit(path: string): Run {
  return (args, objects) => git(path, args, undefined, undefined, { localOnly: true, objects });
}

export function output(result: GitResult) {
  if (result.code || result.truncated) throw Error('Branch check failed');
  return result.stdout;
}

const names = (text: string) => text.split('\0').filter(Boolean);

/** Only exit 1 with a complete tree and paths is a conflict. Never parse human merge messages. */
export async function merge(run: Run, left: string, right: string, objects?: string) {
  const result = await run(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', left, right], objects);
  const [tree, ...files] = names(result.stdout);
  if (result.truncated || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree) || !result.stdout.endsWith('\0')
    || result.code !== (files.length ? 1 : 0)) throw Error('Could not test a merge');
  return { tree, files };
}

/** Diff committed tips only. Direct even the temporary trees/blobs of a trial merge away from the checkout. */
export async function compare(run: Run, main: Tip, tips: Tip[], now: number, previous?: Flights): Promise<Flights> {
  const result: Flights = { branches: [], shared: [], conflicts: [] };
  if (!tips.length) return result;
  const source = output(await run(['rev-parse', '--path-format=absolute', '--git-path', 'objects'])).trimEnd();
  const objects = await mkdtemp(join(tmpdir(), 'dashboard-merge-'));
  try {
    await mkdir(join(objects, 'info'));
    await writeFile(join(objects, 'info', 'alternates'), source + '\n');
    const touched = new Map<string, Tip[]>();
    async function check(left: Tip, right: Tip) {
      const { files } = await merge(run, left.oid, right.oid, objects);
      if (!files.length) return;
      const prior = previous?.conflicts.find(c => c.branches[0] === left.name && c.branches[1] === right.name);
      result.conflicts.push({ branches: [left.name, right.name], files, since: prior?.since ?? now });
    }
    for (const tip of tips) {
      const base = await run(['merge-base', main.oid, tip.oid]);
      if (base.code === 1 && !base.stderr) continue; // An orphan history, e.g. the mockups archive.
      const from = output(base).trim();
      if (from === tip.oid) continue; // Already merged.
      const files = names(output(await run(['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', from, tip.oid, '--'])));
      result.branches.push({ name: tip.name, issue: tip.issue, files });
      await check(main, tip);
      const peers = new Set<Tip>();
      for (const file of files) {
        const others = touched.get(file) ?? [];
        for (const other of others) peers.add(other);
        others.push(tip);
        touched.set(file, others);
      }
      for (const peer of peers) await check(peer, tip);
    }
    for (const [path, branches] of touched) {
      if (branches.length > 1) result.shared.push({ path, branches: branches.map(t => t.name) });
    }
    return result;
  } finally {
    await rm(objects, { recursive: true, force: true });
  }
}
