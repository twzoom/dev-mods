// The Resumes the dashboard started for failed CI runs: one append-only file per repository.
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CiStart, Repo } from '../types.ts';
import { slug } from './github.ts';

// Attempts are counted from these lines: a pull request older than 200 later starts counts anew after a restart.
const KEPT = 200;

function parse(text: string): CiStart | undefined {
  let line: any;
  try { line = JSON.parse(text); } catch { return; }
  return line?.v === 1 && Number.isSafeInteger(line.at) && Number.isSafeInteger(line.pr) && Number.isSafeInteger(line.run)
    && Number.isSafeInteger(line.issue) && typeof line.head === 'string' && ['claude', 'codex'].includes(line.host)
    ? line : undefined;
}

type Log = { lines: CiStart[]; torn: boolean; work: Promise<void> };

export class CiLog {
  private logs = new Map<string, Log>();
  private readonly directory: string;
  constructor(directory: string) { this.directory = join(directory, 'ci'); }

  private file(repo: Repo) {
    const parts = slug(repo).split('/');
    if (parts.length !== 3 || parts.some(part => !/^[\w.-]+$/.test(part) || /^\.+$/.test(part))) throw Error('Invalid repository name');
    return join(this.directory, parts[0], parts[1], parts[2] + '.jsonl');
  }

  private log(repo: Repo): Log {
    const key = slug(repo);
    let log = this.logs.get(key);
    if (!log) {
      const made: Log = { lines: [], torn: false, work: Promise.resolve() };
      made.work = (async () => {
        let text: string;
        try { text = await readFile(this.file(repo), 'utf8'); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        made.lines = text.split('\n').map(parse).filter(line => line !== undefined).slice(-KEPT);
        made.torn = text !== '' && !text.endsWith('\n');
      })();
      // A log that can't be read is tried again: without it a start could repeat.
      made.work.catch(() => { this.logs.delete(key); });
      this.logs.set(key, log = made);
    }
    return log;
  }

  /** The lines on file, once read. Fails when the file is there and can't be read. */
  async read(repo: Repo): Promise<readonly CiStart[]> {
    const log = this.log(repo);
    await log.work;
    return log.lines;
  }

  /** The line counts from now on, even when it can't be written. */
  add(repo: Repo, line: CiStart) {
    const log = this.log(repo);
    log.work = log.work.then(async () => {
      log.lines = [...log.lines, line].slice(-KEPT);
      try {
        const file = this.file(repo);
        await mkdir(dirname(file), { recursive: true });
        // Half a line from a crash must not swallow this one.
        await appendFile(file, (log.torn ? '\n' : '') + JSON.stringify(line) + '\n', 'utf8');
        log.torn = false;
      } catch (error) { console.error('Dashboard CI log:', (error as Error).message); }
    });
    return log.work;
  }

  /** The lines read so far. */
  lines(repo: Repo): readonly CiStart[] { return this.logs.get(slug(repo))?.lines ?? []; }
}
