import { watch, type FSWatcher } from 'node:fs';
import { readdir, readFile, mkdir, stat } from 'node:fs/promises';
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
  private watchers = new Map<string, { watcher: FSWatcher; identity: string }>();
  private closed = false;
  private reconciling?: Promise<void>;
  private again = false;
  private readonly folder: string;
  private readonly changed: () => void;
  constructor(folder: string, changed: () => void) { this.folder = folder; this.changed = changed; }

  /** A folder can be replaced after a run has listed it, so a call during that run makes it look once more. */
  reconcile(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.reconciling) { this.again = true; return this.reconciling; }
    const run = async () => {
      try {
        do { this.again = false; await this.look(); } while (this.again && !this.closed);
      } finally { this.reconciling = undefined; }
    };
    return this.reconciling = run();
  }

  private async look() {
    const { head, common } = await gitDirectories(this.folder);
    const paths = new Set([head, common, ...await folders(join(common, 'refs')), ...await folders(join(common, 'worktrees'))]);
    for (const [path, entry] of this.watchers) {
      if (!paths.has(path)) { entry.watcher.close(); this.watchers.delete(path); }
    }
    for (const path of paths) {
      if (this.closed) return;
      try {
        const info = await stat(path);
        if (this.closed) return;
        const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
        const existing = this.watchers.get(path);
        if (existing?.identity === identity) continue;
        if (existing) { existing.watcher.close(); this.watchers.delete(path); this.changed(); }
        const watcher = watch(path, (_event, name) => {
          if (this.closed) return;
          if (path !== head && path !== common || !name || /^(HEAD|packed-refs|refs|worktrees|config)(\.lock)?$/.test(name)) {
            this.changed();
            void this.reconcile().catch(() => {});
          }
        });
        watcher.on('error', () => {
          watcher.close();
          if (this.watchers.get(path)?.watcher === watcher) {
            this.watchers.delete(path);
            if (!this.closed) this.changed();
          }
        });
        this.watchers.set(path, { watcher, identity });
      } catch { /* The directory may be replaced by Git. */ }
    }
  }

  close() { this.closed = true; for (const entry of this.watchers.values()) entry.watcher.close(); this.watchers.clear(); }
}

export type FlowNote = { repo: string; number: number; kind: string; at: number; key?: string };

export class NotesWatch {
  private watcher?: FSWatcher;
  private identity?: string;
  private seen = new Map<string, string>();
  private latest = new Map<string, FlowNote>();
  private closed = false;
  private scanning = false;
  private again = false;
  private directory: string;
  private changed: (repo: string) => void;
  constructor(directory: string, changed: (repo: string) => void) { this.directory = directory; this.changed = changed; }

  notes() { return [...this.latest.values()]; }

  async reconcile() {
    if (this.closed) return;
    if (this.scanning) { this.again = true; return; }
    this.scanning = true;
    try {
      do {
        this.again = false;
        await mkdir(this.directory, { recursive: true });
        const info = await stat(this.directory);
        if (this.closed) return;
        const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
        if (!this.watcher || identity !== this.identity) {
          this.watcher?.close();
          const watcher = watch(this.directory, () => { void this.reconcile().catch(() => {}); });
          watcher.on('error', () => { watcher.close(); if (this.watcher === watcher) this.watcher = undefined; });
          this.watcher = watcher;
          this.identity = identity;
        }
        const names = new Set(await readdir(this.directory));
        for (const name of this.seen.keys()) if (!names.has(name)) {
          const old = this.latest.get(name);
          this.latest.delete(name);
          this.seen.delete(name);
          if (old) this.changed(old.repo);
        }
        for (const name of names) {
          if (this.closed) return;
          if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
          try {
            const path = join(this.directory, name);
            const file = await stat(path);
            const version = `${file.ino}:${file.mtimeMs}:${file.size}`;
            if (this.seen.get(name) === version) continue;
            const note = JSON.parse(await readFile(path, 'utf8'));
            if (this.closed) return;
            this.seen.set(name, version);
            this.latest.delete(name);
            if (note.v === 1 && typeof note.repo === 'string' && /^[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(note.repo) &&
              Number.isSafeInteger(note.number) && note.number > 0 && ['pr-opened', 'pr-merged', 'in-work', 'plan-review', 'code-review', 'mockups'].includes(note.kind)) {
              this.latest.set(name, { repo: note.repo.toLowerCase(), number: note.number, kind: note.kind, at: file.mtimeMs,
                ...note.kind === 'in-work' && { key: name.slice(0, -5) } });
              this.changed(note.repo.toLowerCase());
            }
          } catch { /* Atomic writes may race with replacement. */ }
        }
      } while (this.again && !this.closed);
    } finally { this.scanning = false; }
  }

  close() { this.closed = true; this.watcher?.close(); }
}
