// The Resumes the dashboard started by itself, for failed CI runs and for conflicts: one append-only file per repository and kind.
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CiStart, ConflictStart, Repo } from '../types.ts';
import { slug } from './github.ts';

// Attempts are counted from these lines: a pull request older than 200 later starts counts anew after a restart.
const KEPT = 200;

function parse(text: string, counts: string[]) {
  let line: any;
  try { line = JSON.parse(text); } catch { return; }
  return line?.v === 1 && counts.every(key => Number.isSafeInteger(line[key]))
    && typeof line.head === 'string' && ['claude', 'codex'].includes(line.host)
    ? line : undefined;
}

type Log<Line> = { lines: Line[]; torn: boolean; work: Promise<void> };

class StartLog<Line extends CiStart | ConflictStart> {
  private logs = new Map<string, Log<Line>>();
  private readonly directory: string;
  private readonly kind: string;
  private readonly counts: string[];
  constructor(directory: string, kind: string, counts: string[]) {
    this.directory = join(directory, kind); this.kind = kind; this.counts = counts;
  }

  private file(repo: Repo) {
    const parts = slug(repo).split('/');
    if (parts.length !== 3 || parts.some(part => !/^[\w.-]+$/.test(part) || /^\.+$/.test(part))) throw Error('Invalid repository name');
    return join(this.directory, parts[0], parts[1], parts[2] + '.jsonl');
  }

  private log(repo: Repo): Log<Line> {
    const key = slug(repo);
    let log = this.logs.get(key);
    if (!log) {
      const made: Log<Line> = { lines: [], torn: false, work: Promise.resolve() };
      made.work = (async () => {
        let text: string;
        try { text = await readFile(this.file(repo), 'utf8'); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        made.lines = text.split('\n').map(line => parse(line, this.counts)).filter(line => line !== undefined).slice(-KEPT);
        made.torn = text !== '' && !text.endsWith('\n');
      })();
      // A log that can't be read is tried again: without it a start could repeat.
      made.work.catch(() => { this.logs.delete(key); });
      this.logs.set(key, log = made);
    }
    return log;
  }

  /** The lines on file, once read. Fails when the file is there and can't be read. */
  async read(repo: Repo): Promise<readonly Line[]> {
    const log = this.log(repo);
    await log.work;
    return log.lines;
  }

  /** The line counts from now on, even when it can't be written. */
  add(repo: Repo, line: Line) {
    const log = this.log(repo);
    log.work = log.work.then(async () => {
      log.lines = [...log.lines, line].slice(-KEPT);
      try {
        const file = this.file(repo);
        await mkdir(dirname(file), { recursive: true });
        // Half a line from a crash must not swallow this one.
        await appendFile(file, (log.torn ? '\n' : '') + JSON.stringify(line) + '\n', 'utf8');
        log.torn = false;
      } catch (error) { console.error(`Dashboard ${this.kind} log:`, (error as Error).message); }
    });
    return log.work;
  }

  /** The lines read so far. */
  lines(repo: Repo): readonly Line[] { return this.logs.get(slug(repo))?.lines ?? []; }
}

export class CiLog extends StartLog<CiStart> {
  constructor(directory: string) { super(directory, 'ci', ['at', 'pr', 'run', 'issue']); }
}

export class ConflictLog extends StartLog<ConflictStart> {
  constructor(directory: string) { super(directory, 'conflicts', ['at', 'pr', 'issue']); }
}
