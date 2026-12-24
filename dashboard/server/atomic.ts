/** Replaces files as a whole, so that a crash leaves the old one or the new one. */
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

/** A virus scanner can hold a file that was just written. */
export const HELD = ['EPERM', 'EACCES', 'EBUSY'];
export const WAITS = [50, 100, 200, 400, 800];

/** Moves a file, again after a moment while another program holds it. */
export async function moveFile(from: string, to: string, move: (from: string, to: string) => Promise<void> = rename) {
  for (const wait of [...WAITS, 0]) {
    try { return await move(from, to); }
    catch (error) {
      if (!wait || !HELD.includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await new Promise(done => { setTimeout(done, wait); });
    }
  }
}

/** Only the owner can read the new file. `move` is `rename` for a caller that tries again by itself. */
export async function replaceFile(file: string, text: string, move = moveFile as (from: string, to: string) => Promise<void>) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await mkdir(dirname(file), { recursive: true });
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(text, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    await move(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}
