/** Remembers which Inbox items and ended sessions the owner dismissed, also after a restart. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { replaceFile, whenFree } from './atomic.ts';
import type { Session } from '../types.ts';

/** How long a dismissal is kept. Its item is long gone by then. */
const KEPT = 30 * 86_400_000;

/** The ID of a session among them. */
export const sessionItem = ({ host, id }: Pick<Session, 'host' | 'id'>) => `session:${host}:${id}`;

/** `~/.dev-mods/dismissed/inbox.json`. Without a folder nothing is written. */
export class Dismissed {
  private items = new Map<string, number>();
  private saving: Promise<unknown> = Promise.resolve();
  private readonly file?: string;
  private readonly now: () => number;
  constructor(directory?: string, now = Date.now) {
    this.file = directory && join(directory, 'dismissed', 'inbox.json'); this.now = now;
  }

  /** A file that can't be read must not keep the dashboard from starting: the items only show again. */
  async load() {
    if (!this.file) return;
    try {
      const data = JSON.parse(await whenFree(() => readFile(this.file!, 'utf8')));
      if (data?.v !== 1 || typeof data.items !== 'object' || !data.items) throw new Error('Unknown format');
      this.items = new Map(Object.entries(data.items).filter((entry): entry is [string, number] => Number.isSafeInteger(entry[1])));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Dashboard dismissed items:', (error as Error).message);
    }
  }

  has(id: string) { return this.items.has(id); }

  /** Whether it was dismissed at `time` or later, so that anything newer shows it again. */
  since(id: string, time: number) { return (this.items.get(id) ?? -Infinity) >= time; }

  /** One call at a time, as each rewrites the file. The items stay when they can't be saved. */
  add(...ids: string[]) {
    const saved = this.saving.then(async () => {
      const now = this.now();
      const items = new Map([...this.items].filter(([, at]) => now - at < KEPT));
      for (const id of ids) items.set(id, now);
      if (this.file) await replaceFile(this.file, JSON.stringify({ v: 1, items: Object.fromEntries(items) }) + '\n');
      this.items = items;
    });
    this.saving = saved.catch(() => {});
    return saved;
  }
}
