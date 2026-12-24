import { expect, it, vi } from 'vitest';
import { MAX_BYTES, MAX_FILES } from '../../shares';
import type { DropManifest } from '../../types';
import { collect, FileBoxes, fromInput, guardDrops, type FileApi, type Gathered } from './files';
import { GoneError } from './state';

type Tree = { [name: string]: string | Tree };
const file = (name: string, text = 'x', path?: string) => {
  const made = new File([text], name);
  if (path) Object.defineProperty(made, 'webkitRelativePath', { value: path });
  return made;
};
/** A dropped entry as the browser offers it: at most 100 children per read. */
function entry(name: string, tree: string | Tree): FileSystemEntry {
  if (typeof tree === 'string') return { name, isDirectory: false, isFile: true, file: (done: (file: File) => void) => done(file(name, tree)) } as unknown as FileSystemEntry;
  return { name, isDirectory: true, isFile: false, createReader: () => {
    const children = Object.entries(tree).map(([child, inside]) => entry(child, inside));
    return { readEntries: (done: (some: FileSystemEntry[]) => void) => done(children.splice(0, 100)) };
  } } as unknown as FileSystemEntry;
}
const items = (tree: Tree) => Object.entries(tree).map(([name, inside]) => ({ kind: 'file' as const, webkitGetAsEntry: () => entry(name, inside),
  getAsFile: () => typeof inside === 'string' ? file(name, inside) : null }));
const listed = ({ items }: Gathered) => Object.fromEntries(items.map(item => [item.name + (item.folder ? '/' : ''), item.files.map(({ path }) => path.join('/'))]));

it('a dropped folder keeps its structure', async () => {
  const many = Object.fromEntries(Array.from({ length: 250 }, (_, index) => [`f${index}`, 'x']));
  const found = await collect(items({ 'a.txt': 'x', plans: { 'b.md': 'x', deep: { 'c.md': 'x' }, many, '.git': { HEAD: 'x' }, node_modules: { x: 'x' }, 'aux.txt': 'x' } }));
  const paths = listed(found);
  expect(Object.keys(paths)).toEqual(['a.txt', 'plans/']);
  expect(paths['a.txt']).toEqual(['']);
  expect(paths['plans/'].slice(0, 2)).toEqual(['b.md', 'deep/c.md']);
  expect(paths['plans/']).toHaveLength(252);
  expect(found.leftOut).toBe('Left out: .git, node_modules, 1 with a name that not every system allows');
  // In a worktree it is a file that leads to the original repository.
  const worktree = await collect(items({ tree: { '.git': 'gitdir: x', a: 'x', sub: { '.git': 'gitdir: y', b: 'x' } } }));
  expect([listed(worktree), worktree.leftOut]).toEqual([{ 'tree/': ['a', 'sub/b'] }, 'Left out: .git']);
});

it('the folder picker gives the same drop', async () => {
  const found = await fromInput([file('b.md', 'x', 'plans/b.md'), file('c.md', 'x', 'plans/deep/c.md'), file('HEAD', 'x', 'plans/.git/HEAD')]);
  expect([listed(found), found.leftOut]).toEqual([{ 'plans/': ['b.md', 'deep/c.md'] }, 'Left out: .git']);
  expect(listed(await fromInput([file('a.txt'), file('b.txt')]))).toEqual({ 'a.txt': [''], 'b.txt': [''] });
  const worktree = await fromInput([file('.git', 'gitdir: x', 'tree/.git'), file('a', 'x', 'tree/a')]);
  expect([listed(worktree), worktree.leftOut]).toEqual([{ 'tree/': ['a'] }, 'Left out: .git']);
  const refused = await fromInput([file('a', 'x', 'What?/a'), file('b', 'x', 'What?/b')]);
  expect(refused.problem.match(/What\?/g)).toHaveLength(1);
});

it('a drop over a limit is refused with the reason', async () => {
  const large = file('large');
  Object.defineProperty(large, 'size', { value: MAX_BYTES + 1 });
  await expect(fromInput([large])).rejects.toThrow('more than 200 MB');
  const many = Object.fromEntries(Array.from({ length: MAX_FILES + 1 }, (_, index) => [`f${index}`, '']));
  await expect(collect(items({ many }))).rejects.toThrow('more than 2,000 files');
  const refused = await collect(items({ 'aux.txt': 'x', empty: {}, repo: { '.git': { HEAD: 'x' } }, 'fine.txt': 'x' }));
  expect(Object.keys(listed(refused))).toEqual(['fine.txt']);
  for (const text of ['“aux.txt” can\'t be shared', '“empty” has no files', '“repo” has no files']) expect(refused.problem).toContain(text);
  const locked = { ...entry('locked.txt', 'x'), file: (_: unknown, fail: () => void) => fail() } as unknown as FileSystemEntry;
  await expect(collect([{ kind: 'file', webkitGetAsEntry: () => locked, getAsFile: () => null }])).rejects.toThrow('“locked.txt” could not be read');
});

function setup() {
  let next = 0;
  const counts = new Map<string, number>();
  const log: string[] = [];
  const upload = vi.fn(async ({ share, items: dropped }: DropManifest) => {
    log.push(`upload ${share ?? 'new'} ${dropped.map(item => item.name)}`);
    const id = share ?? `share${++next}`;
    // As on the server, the numbers start again in each share.
    const first = (counts.get(id) ?? 0) + 1;
    counts.set(id, first + dropped.length - 1);
    return { share: id, items: dropped.map((item, index) => ({ id: first + index, name: item.name, folder: item.folder, files: item.files.length, size: 1 })) };
  });
  const remove = vi.fn(async (share: string, item: number) => { log.push(`remove ${share} ${item}`); });
  const files = new FileBoxes({ upload, remove } satisfies FileApi);
  const drop = (name: string, key = 'row') => files.add(key, fromInput([file(name)]));
  const names = (key = 'row') => files.get(key).items.map(item => item.name);
  return { files, drop, names, log, upload, remove };
}

it('files stay until they are sent', async () => {
  const { files, drop, names, log, upload } = setup();
  const drops = [drop('a'), drop('b')];
  expect(files.get('row').copying).toBe(true);
  await Promise.all(drops);
  expect([names(), log, files.get('row').copying]).toEqual([['a', 'b'], ['upload new a', 'upload share1 b'], false]);

  await expect(files.send(['row'], async () => { throw new Error('refused'); })).rejects.toThrow('refused');
  expect(names()).toEqual(['a', 'b']);
  upload.mockRejectedValueOnce(new Error('disk full'));
  await drop('c');
  expect([names(), files.get('row').problem, files.get('row').copying]).toEqual([['a', 'b'], 'disk full', false]);

  // A drop during a send waits for it, and is not lost or sent with it.
  let release = () => {};
  const released = new Promise<void>(done => { release = done; });
  const sent = files.send(['row', 'other'], async shares => { await released; return shares; });
  const late = drop('d');
  const removed = files.remove('row', 1);
  release();
  expect(await sent).toEqual(['share1', undefined]);
  await Promise.all([late, removed]);
  // Remove was for the file that was sent, not for the new one with the same number.
  expect([names(), files.get('row').share, log.at(-1)]).toEqual([['d'], 'share2', 'upload new d']);

  // Nothing goes while files are on their way, as they could fail.
  upload.mockRejectedValueOnce(new Error('disk full'));
  const failing = drop('e');
  const run = vi.fn(async () => {});
  await expect(files.send(['row'], run)).rejects.toThrow('still being copied');
  await failing;
  expect(run).not.toHaveBeenCalled();
});

it('a share that is gone does not block its row', async () => {
  const { files, drop, names, log, remove, upload } = setup();
  await drop('a');
  remove.mockRejectedValueOnce(new Error('busy'));
  const [{ id }] = files.get('row').items;
  await files.remove('row', id);
  expect([names(), files.get('row').problem]).toEqual([['a'], 'busy']);
  await files.remove('row', id);
  expect(files.get('row')).toMatchObject({ share: undefined, items: [], problem: '' });
  await drop('b');
  expect(log.at(-1)).toBe('upload new b');

  await expect(files.send(['row'], async () => { throw new GoneError('Those are gone'); })).rejects.toThrow('gone');
  expect(files.get('row')).toMatchObject({ share: undefined, items: [], problem: 'Those are gone' });
  await Promise.all([drop('one'), drop('two', 'other')]);
  const { share } = files.get('other');
  await expect(files.send(['row', 'other'], async () => { throw new GoneError('Those are gone', share); })).rejects.toThrow('gone');
  expect([names(), names('other')]).toEqual([['one'], []]);
  await files.send(['row'], async () => {});

  await drop('c');
  upload.mockRejectedValueOnce(new GoneError('gone'));
  await drop('d');
  expect([names(), log.at(-1)]).toEqual([['d'], 'upload new d']);
  expect(files.get('row').problem).toContain('dropped before are gone');
});

it('a drop beside a box does not open the file', () => {
  const target = new EventTarget();
  const stop = guardDrops(target);
  const event = (type: string, types: string[]) => Object.assign(new Event(type, { cancelable: true }), { dataTransfer: { types, dropEffect: 'copy' } });
  const send = (made: Event) => { target.dispatchEvent(made); return made.defaultPrevented; };
  expect([send(event('dragover', ['Files'])), send(event('drop', ['Files'])), send(event('drop', ['text/plain']))]).toEqual([true, true, false]);
  stop();
  expect(send(event('drop', ['Files']))).toBe(false);
});
