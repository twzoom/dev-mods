// What the dashboard updated and merged: one append-only file per repository.
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ActivityLine, Repo } from '../types.ts';
import { slug } from './github.ts';

const KEPT = 200;
const SHOWN = 10;
const kinds = ['update', 'held', 'merge', 'stopped', 'agent-stop'];

function parse(text: string): ActivityLine | undefined {
  let line: any;
  try { line = JSON.parse(text); } catch { return; }
  if (line?.v !== 1 || !kinds.includes(line.kind) || !Number.isSafeInteger(line.at)) return;
  // The stop of a complete agent is about no pull request.
  return line.kind === 'agent-stop' && line.via === 'complete' || Number.isSafeInteger(line.pr) && typeof line.branch === 'string' ? line : undefined;
}

type Log = { lines: ActivityLine[]; torn: boolean; work: Promise<void> };

export class Activity {
  private logs = new Map<string, Log>();
  private readonly directory: string;
  constructor(directory: string) { this.directory = join(directory, 'activity'); }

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
        try { text = await readFile(this.file(repo), 'utf8'); } catch { return; }
        made.lines = text.split('\n').map(parse).filter(line => line !== undefined).slice(-KEPT);
        made.torn = text !== '' && !text.endsWith('\n');
      })();
      this.logs.set(key, log = made);
    }
    return log;
  }

  load(repo: Repo) { return this.log(repo).work; }

  /** The line counts from now on, even when it can't be written. */
  add(repo: Repo, line: ActivityLine) { return this.append(repo, line); }

  /** A `held` line once per pull request, commit and reason, however often an update is looked at. */
  once(repo: Repo, line: ActivityLine) {
    return this.append(repo, line, kept => kept.kind === 'held' && kept.pr === line.pr && kept.head === line.head && kept.error === line.error);
  }

  private append(repo: Repo, line: ActivityLine, same?: (kept: ActivityLine) => boolean) {
    const log = this.log(repo);
    // The chain starts with the read of the file, so `same` also sees lines from before a restart.
    log.work = log.work.then(async () => {
      if (same && log.lines.some(same)) return;
      log.lines = [...log.lines, line].slice(-KEPT);
      try {
        const file = this.file(repo);
        await mkdir(dirname(file), { recursive: true });
        // Half a line from a crash must not swallow this one.
        await appendFile(file, (log.torn ? '\n' : '') + JSON.stringify(line) + '\n', 'utf8');
        log.torn = false;
      } catch (error) { console.error('Dashboard activity:', (error as Error).message); }
    });
    return log.work;
  }

  lines(repo: Repo): readonly ActivityLine[] { return this.logs.get(slug(repo))?.lines ?? []; }

  /** The newest lines, newest first. */
  recent(repo: Repo) { return this.lines(repo).slice(-SHOWN).reverse(); }

  /** Why the last Merge ready run stopped, unless a later one got further. */
  stopped(repo: Repo) {
    const last = this.lines(repo).findLast(line => line.via === 'merge-ready');
    return last?.kind === 'stopped' ? last : undefined;
  }
}
