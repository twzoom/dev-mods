/** Reads a transcript from its end, as the newest lines are the ones that count and the file can be large. */
import { open } from 'node:fs/promises';

const FIRST_READ = 256 * 1024;
const LAST_READ = 16 * 1024 * 1024;

/** What `pick` finds in the newest line that has it. `null` from `pick` ends the search without a result. */
export async function newest<T>(path: string, pick: (line: any) => T | null | undefined): Promise<T | undefined> {
  let file;
  try { file = await open(path, 'r'); } catch { return; }
  try {
    const { size } = await file.stat();
    for (let length = FIRST_READ; ; length *= 4) {
      const start = Math.max(0, size - length);
      const data = Buffer.alloc(size - start);
      const { bytesRead } = await file.read(data, 0, data.length, start);
      const lines = data.subarray(0, bytesRead).toString('utf8').split('\n');
      // A read that starts inside a line leaves the first one cut.
      if (start) lines.shift();
      for (let index = lines.length - 1; index >= 0; index--) {
        let line: unknown;
        try { line = JSON.parse(lines[index]); } catch { continue; }
        const found = line ? pick(line) : undefined;
        if (found === null) return;
        if (found !== undefined) return found;
      }
      if (!start || length >= LAST_READ) return;
    }
  } catch { return; }
  finally { await file.close(); }
}
