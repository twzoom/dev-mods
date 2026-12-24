import { useSyncExternalStore } from 'react';
import { dropProblem, LEFT_OUT, MAX_FILES, nameProblem, sizeProblem } from '../../shares';
import type { Dropped, DropManifest, SharedItem } from '../../types';
import { GoneError, shareFiles, unshare, type Session } from './state';
import { sessionKey } from './work';

type Entry = { path: string[]; file: File };
type Item = { name: string; folder: boolean; files: Entry[] };
/** What a drop holds. `problem` says why something in it is not copied, `leftOut` what is never copied. */
export type Gathered = { items: Item[]; leftOut: string; problem: string };

/** Collects the files of one drop, by the same rules whichever way they came. */
class Gathering {
  private readonly items = new Map<string, Item>();
  private readonly problems = new Set<string>();
  private readonly folders = new Set<string>();
  private names = 0;
  private count = 0;
  private bytes = 0;

  problem(text: string) { this.problems.add(text); }

  /** Whether the item can be shared at all. */
  open(name: string, folder: boolean, key = name): Item | undefined {
    const found = this.items.get(key);
    if (found) return found;
    const why = nameProblem(name);
    if (why) { this.problem(`“${name.slice(0, 80)}” can't be shared: ${why}`); return; }
    const item: Item = { name, folder, files: [] };
    this.items.set(key, item);
    return item;
  }

  /** Whether an entry inside a folder is copied. */
  takes(name: string) {
    if (LEFT_OUT.includes(name.toLowerCase())) { this.folders.add(name); return false; }
    if (nameProblem(name)) { this.names++; return false; }
    return true;
  }

  add(item: Item, path: string[], file: File) {
    const problem = sizeProblem(++this.count, this.bytes += file.size);
    if (problem) throw new Error(problem);
    item.files.push({ path, file });
  }

  done(): Gathered {
    const items = [...this.items.values()];
    for (const item of items) if (!item.files.length) this.problem(`“${item.name}” has no files to share`);
    const left = [...this.folders, ...this.names ? [`${this.names} with a name that not every system allows`] : []];
    return { items: items.filter(item => item.files.length), problem: [...this.problems].join('. '), leftOut: left.length ? `Left out: ${left.join(', ')}` : '' };
  }
}

const unreadable = (name: string) => new Error(`“${name.slice(0, 80)}” could not be read. Look whether it is still there and open nowhere else.`);
const fileOf = (entry: FileSystemFileEntry) => new Promise<File>((done, fail) => { entry.file(done, () => fail(unreadable(entry.name))); });

async function childrenOf(entry: FileSystemDirectoryEntry) {
  const reader = entry.createReader();
  const found: FileSystemEntry[] = [];
  // One read answers at most 100 entries, and an empty one is the end.
  for (;;) {
    const some = await new Promise<FileSystemEntry[]>((done, fail) => { reader.readEntries(done, () => fail(unreadable(entry.name))); });
    if (!some.length) return found;
    found.push(...some);
    if (found.length > MAX_FILES * 2) throw new Error(sizeProblem(MAX_FILES + 1, 0));
  }
}

const isFolder = (entry: FileSystemEntry): entry is FileSystemDirectoryEntry => entry.isDirectory;

/** Reads what was dropped. The entries are taken before the first wait, as the browser forgets them after the event. */
export function collect(items: Iterable<Pick<DataTransferItem, 'kind' | 'webkitGetAsEntry' | 'getAsFile'>>): Promise<Gathered> {
  const dropped = [...items].filter(item => item.kind === 'file').map(item => ({ entry: item.webkitGetAsEntry(), file: item.getAsFile() }));
  return (async () => {
    const found = new Gathering();
    async function walk(item: Item, folder: FileSystemDirectoryEntry, path: string[]) {
      for (const child of await childrenOf(folder)) {
        if (!found.takes(child.name)) continue;
        if (isFolder(child)) await walk(item, child, [...path, child.name]);
        else found.add(item, [...path, child.name], await fileOf(child as FileSystemFileEntry));
      }
    }
    for (const [index, { entry, file }] of dropped.entries()) {
      const name = entry?.name ?? file?.name;
      if (name === undefined) continue;
      const item = found.open(name, entry?.isDirectory ?? false, String(index));
      if (!item) continue;
      if (entry && isFolder(entry)) await walk(item, entry, []);
      else found.add(item, [], file ?? await fileOf(entry as FileSystemFileEntry));
    }
    return found.done();
  })();
}

/** What a file or folder button picked. A picked folder names itself in each file's path. */
export async function fromInput(files: Iterable<File>): Promise<Gathered> {
  const found = new Gathering();
  for (const [index, file] of [...files].entries()) {
    const [top, ...path] = file.webkitRelativePath ? file.webkitRelativePath.split('/') : [file.name];
    const item = found.open(top, path.length > 0, path.length ? top : String(index));
    if (item && path.every(name => found.takes(name))) found.add(item, path, file);
  }
  return found.done();
}

export type Box = {
  share?: string; items: readonly SharedItem[]; copying: boolean; problem: string; leftOut: string;
};
const EMPTY: Box = { items: [], copying: false, problem: '', leftOut: '' };
export type FileApi = {
  upload: (manifest: DropManifest, files: File[]) => Promise<Dropped>;
  remove: (share: string, item: number) => Promise<unknown>;
};

/**
 * The files the owner gathered for agents, by row. They live outside the page's components, so that they stay while a row moves
 * to another section and every box of a row shows the same ones.
 */
export class FileBoxes {
  private readonly boxes = new Map<string, Box>();
  private readonly listeners = new Set<() => void>();
  /** The last thing under way per box. Uploads, removals and sends follow each other. */
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly uploads = new Map<string, number>();
  private readonly api: FileApi;
  constructor(api: FileApi) { this.api = api; }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  get = (key: string): Box => this.boxes.get(key) ?? EMPTY;
  set(key: string, change: Partial<Box>) {
    this.boxes.set(key, { ...this.get(key), ...change });
    for (const listener of this.listeners) listener();
  }

  private queue<T>(keys: string[], run: () => Promise<T>): Promise<T> {
    const next = Promise.all(keys.map(key => this.tails.get(key))).then(run);
    for (const key of keys) this.tails.set(key, next.catch(() => {}));
    return next;
  }

  /** Copies a drop to the dashboard. It never rejects: what went wrong stands in the box. */
  add(key: string, gathering: Promise<Gathered>): Promise<void> {
    this.uploads.set(key, (this.uploads.get(key) ?? 0) + 1);
    this.set(key, { copying: true, problem: '', leftOut: '' });
    // It can fail before its turn comes.
    gathering.catch(() => {});
    return this.queue([key], async () => {
      try {
        const { items, leftOut, problem } = await gathering;
        const notes = [problem];
        if (items.length) {
          const manifest = items.map(({ name, folder, files }) => ({ name, folder, files: files.map(({ path, file }) => ({ path, size: file.size })) }));
          const wrong = dropProblem(manifest);
          if (wrong) throw new Error(wrong);
          const files = items.flatMap(item => item.files.map(({ file }) => file));
          const upload = () => this.api.upload({ share: this.get(key).share, items: manifest }, files);
          const dropped = await upload().catch(async error => {
            if (!(error instanceof GoneError)) throw error;
            notes.push('The files dropped before are gone from the dashboard, so drop them again');
            this.set(key, { share: undefined, items: [] });
            return upload();
          });
          this.set(key, { share: dropped.share, items: [...this.get(key).items, ...dropped.items] });
        }
        this.set(key, { leftOut, problem: notes.filter(Boolean).join('. ') });
      } catch (error) { this.set(key, { problem: (error as Error).message }); }
      finally {
        const left = this.uploads.get(key)! - 1;
        this.uploads.set(key, left);
        this.set(key, { copying: left > 0 });
      }
    });
  }

  /** The item leaves the list once its copy is gone, so nothing that is still there looks removed. */
  remove(key: string, item: number): Promise<void> {
    const { share } = this.get(key);
    return this.queue([key], async () => {
      // Item numbers start again in each share, and a send can have emptied the box meanwhile.
      if (!share || this.get(key).share !== share) return;
      try {
        await this.api.remove(share, item);
        const items = this.get(key).items.filter(({ id }) => id !== item);
        this.set(key, { items, problem: '', ...!items.length && { share: undefined, leftOut: '' } });
      } catch (error) { this.set(key, { problem: (error as Error).message }); }
    });
  }

  /**
   * Runs a send with the shares of these boxes and empties them once it worked. A drop meanwhile waits for it. While files are
   * on their way nothing is sent, as it would go without them if they fail.
   */
  async send<T>(keys: string[], run: (shares: (string | undefined)[]) => Promise<T>): Promise<T> {
    if (keys.some(key => this.get(key).copying)) throw new Error('Your files are still being copied. Try again in a moment.');
    return this.queue(keys, async () => {
      const shares = keys.map(key => this.get(key).share);
      const empty = (problem: string, only?: string) => keys.forEach((key, index) => {
        if (shares[index] && (!only || shares[index] === only)) this.set(key, { share: undefined, items: [], leftOut: '', problem });
      });
      try {
        const done = await run(shares);
        empty('');
        return done;
      } catch (error) {
        if (error instanceof GoneError) empty(error.message, error.share);
        throw error;
      }
    });
  }

  /** Fills a box with made-up files, as a sample's screenshots can't drop any. */
  seed(key: string, items: SharedItem[]) { this.set(key, { share: '5a3b1e5a3b1e5a3b', items }); }
}

/** Names the first file that the browser can no longer read, which an upload only reports as a lost connection. */
async function firstUnreadable(files: File[]) {
  for (const file of files) {
    try { await file.slice(0, 1).arrayBuffer(); } catch { return file.name; }
  }
}

const token = () => location.hash.slice(1);
export const boxes = new FileBoxes({
  upload: async (manifest, files) => {
    try { return await shareFiles(token(), manifest, files); }
    catch (error) {
      if (!(error instanceof TypeError)) throw error;
      const name = await firstUnreadable(files);
      throw name === undefined ? new Error('The dashboard could not be reached') : unreadable(name);
    }
  },
  remove: (share, item) => unshare(token(), share, item),
});

/**
 * The box of a row. A session without an issue has a row of its own until it gets one, and what was dropped there stays in the
 * box of that row, so it shows on the issue's row until it is sent.
 */
export function boxOf(key: string, sessions: Pick<Session, 'host' | 'id'>[]) {
  return [key, ...sessions.map(sessionKey)].find(id => { const { items, copying } = boxes.get(id); return copying || items.length > 0; }) ?? key;
}

export function useRowBox(key: string, sessions: Pick<Session, 'host' | 'id'>[]) {
  const read = () => boxOf(key, sessions);
  return useSyncExternalStore(boxes.subscribe, read, read);
}

export function useFiles(key: string): Box {
  const read = () => boxes.get(key);
  return useSyncExternalStore(boxes.subscribe, read, read);
}

export const holdsFiles = (event: Pick<DragEvent, 'dataTransfer'>) => [...event.dataTransfer?.types ?? []].includes('Files');

/** Keeps the browser from opening a file that was dropped beside a box, which would leave the dashboard. */
export function guardDrops(target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>) {
  const cancel = (event: Event) => {
    const drag = event as DragEvent;
    if (drag.defaultPrevented || !holdsFiles(drag)) return;
    drag.preventDefault();
    if (drag.dataTransfer) drag.dataTransfer.dropEffect = 'none';
  };
  target.addEventListener('dragover', cancel);
  target.addEventListener('drop', cancel);
  return () => { target.removeEventListener('dragover', cancel); target.removeEventListener('drop', cancel); };
}

/** The files that the sample's rows start with. */
export function seedSample() {
  boxes.seed('atlas#12', [{ id: 1, name: 'coastline.geojson', folder: false, files: 1, size: 482_113 }, { id: 2, name: 'old exports', folder: true, files: 12, size: 7_340_032 }]);
  boxes.seed('workbench#5', [{ id: 1, name: 'search-timings.csv', folder: false, files: 1, size: 20_480 }]);
  boxes.seed('garden#15', [{ id: 1, name: 'bed-sketch.png', folder: false, files: 1, size: 1_258_291 }]);
}
