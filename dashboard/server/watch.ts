import { watch, type FSWatcher } from 'node:fs';
import { readdir, readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { gitDirectories } from './repos.ts';

async function folders(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return [directory, ... (await Promise.all(entries.filter(e => e.isDirectory())
      .map(e => folders(join(directory, e.name))))).flat()];
  } catch { return []; }
}

export class RefWatch {
  private watchers = new Map<string, FSWatcher>();
  private closed = false;
  private readonly folder: string;
  private readonly changed: () => void;
  constructor(folder: string, changed: () => void) { this.folder = folder; this.changed = changed; }

  async reconcile() {
    if (this.closed) return;
    const { head, common } = await gitDirectories(this.folder);
    const paths = new Set([head, common, ...await folders(join(common, 'refs')), ...await folders(join(common, 'worktrees'))]);
    for (const [path, watcher] of this.watchers) {
      if (!paths.has(path)) { watcher.close(); this.watchers.delete(path); }
    }
    for (const path of paths) {
      if (this.closed || this.watchers.has(path)) continue;
      try {
        const watcher = watch(path, (event, name) => {
          if (path !== head && path !== common || !name || /^(HEAD|packed-refs|refs|worktrees|config)(\.lock)?$/.test(name)) {
            this.changed();
            if (event === 'rename' && !name) { watcher.close(); this.watchers.delete(path); }
            void this.reconcile().catch(() => {});
          }
        });
        watcher.on('error', () => { watcher.close(); this.watchers.delete(path); });
        this.watchers.set(path, watcher);
      } catch { /* The directory may be replaced by Git. */ }
    }
  }

  close() { this.closed = true; for (const watcher of this.watchers.values()) watcher.close(); this.watchers.clear(); }
}

export async function watchNotes(directory: string, changed: (repo: string) => void) {
  await mkdir(directory, { recursive: true });
  const watcher = watch(directory, async (_event, name) => {
    if (!name || !/^[a-f0-9]{64}\.json$/.test(name)) return;
    try {
      const note = JSON.parse(await readFile(join(directory, name), 'utf8'));
      if (note.v === 1 && typeof note.repo === 'string' && /^[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(note.repo) &&
        Number.isSafeInteger(note.number) && note.number > 0 && ['pr-opened', 'pr-merged', 'in-work'].includes(note.kind))
        changed(note.repo.toLowerCase());
    } catch { /* Atomic writes may race with replacement. */ }
  });
  watcher.on('error', () => watcher.close());
  return watcher;
}
