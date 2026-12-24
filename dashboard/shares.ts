/** What can be shared with an agent: the limits and the names, as the page and the server check them. */
import type { DropManifest } from './types.ts';

export const MAX_BYTES = 200 * 1024 * 1024;
export const MAX_FILES = 2000;
/** Never copied from inside a dropped folder, whatever they are: the `.git` file of a worktree leads to the original repository. */
export const LEFT_OUT = ['.git', 'node_modules'];

const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])(?:\s*\..*)?$/i;

/** Why a file or folder can't have this name in the copy, on any system. */
export function nameProblem(name: string): string | undefined {
  if (!name || name === '.' || name === '..') return 'it has no usable name';
  if (name.length > 255) return 'its name is too long';
  // Characters that hide or reorder others would show another name than the agent reads.
  if (/[/\\:<>"|?*\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(name)) return 'its name has a character that not every system allows';
  if (/[. ]$/.test(name)) return 'its name ends with a dot or a space';
  if (DEVICE.test(name)) return 'its name is reserved on Windows';
}

const megabytes = MAX_BYTES / 1024 / 1024;
/** Why a drop of this size is refused. */
export function sizeProblem(files: number, bytes: number): string | undefined {
  if (files > MAX_FILES) return `That is more than ${MAX_FILES.toLocaleString('en')} files, the most one drop can hold`;
  if (bytes > MAX_BYTES) return `That is more than ${megabytes} MB, the most one drop can hold`;
}

/** Why the items can't be stored as they are. */
export function dropProblem(items: DropManifest['items']): string | undefined {
  const files = items.flatMap(item => item.files);
  const size = sizeProblem(files.length, files.reduce((sum, file) => sum + file.size, 0));
  if (size) return size;
  if (!items.length) return 'Nothing was dropped';
  for (const item of items) {
    const wrong = [item.name, ...item.files.flatMap(file => file.path)].map(name => [name, nameProblem(name)] as const).find(([, why]) => why);
    if (wrong) return `“${wrong[0].slice(0, 80)}” can't be shared: ${wrong[1]}`;
    if (!item.files.length) return `“${item.name}” has no files to share`;
    // Some systems take names that differ only in case, or in how an accent is written, for the same one.
    const seen = new Map<string, { path: string; file: boolean }>();
    for (const { path } of item.files) {
      for (let depth = 1; depth <= path.length; depth++) {
        const here = path.slice(0, depth).join('/');
        const key = here.normalize('NFC').toLowerCase();
        const file = depth === path.length;
        const before = seen.get(key);
        if (before && (file || before.file || before.path !== here)) return `“${item.name}” has two entries named “${here.slice(0, 80)}”`;
        seen.set(key, { path: here, file });
      }
    }
  }
}
