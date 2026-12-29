/**
 * Reads every CLI's usage limits for the Usage screen and, through `current`, for batch scheduling,
 * and counts each repository's tokens per issue with py-flow's `usage.py`.
 */
import { join } from 'node:path';
import { findExecutable, type Adapter, type Context, type Found, type Run, type System } from './agents.ts';
import type { IssueTokens, LimitWindow, RepoTokens, SessionHost, ToolId, ToolLimits, UsageState } from '../types.ts';

const MINUTE = 60_000;
/** How often a CLI is asked for its limits. */
const ASK = 5 * MINUTE;
/** A failed read is tried again after 1, 2 and 4 minutes, then as often as any other. */
const wait = (failures: number) => failures ? Math.min(ASK, MINUTE * 2 ** (failures - 1)) : ASK;
const COUNT = 15 * MINUTE;
const SPAN = 7 * 24 * 60 * MINUTE;
const HOSTS: SessionHost[] = ['claude', 'codex'];

export type Folder = { folder: string; path: string };
/** The output of `usage.py --json` for one repository and host. */
export type CountTokens = (path: string, host: SessionHost, since: string) => Promise<string>;

/** Runs this checkout's own `usage.py` in a repository. */
export function tokenReader(checkout: string, system: System, run: (cwd: string) => Run): CountTokens {
  return async (path, host, since) => {
    const uv = findExecutable('uv', system);
    if (!uv) throw new Error('uv was not found on PATH');
    const script = join(checkout, 'plugins', 'py-flow', 'scripts', 'usage.py');
    const result = await run(path)([uv, 'run', '--no-project', '--python', '>=3.14', script,
      '--json', '--host', host, '--since', since]);
    if (result.exitCode) {
      throw new Error(result.stderr.trim().split(/\r?\n/).pop() || `usage.py exited ${result.exitCode}`);
    }
    return result.stdout;
  };
}

type Report = { v: number; issues: { issue: string; input: number; output: number }[] };

function parseReport(output: string): Report['issues'] {
  const data = JSON.parse(output) as Report;
  if (data?.v !== 1 || !Array.isArray(data.issues)) throw new Error('Unexpected usage.py output');
  return data.issues;
}

export type UsageOptions = {
  adapters: Adapter[]; context: Context;
  /** What the update job knows: the CLIs, and whether it is running one now. */
  updates: { readonly busy: boolean; tool: (id: ToolId) => { found?: Found; on: boolean } | undefined };
  /** Absent, no tokens are counted. */
  tokens?: CountTokens;
  now?: () => number;
};

/** `failures` counts the failed reads since the last good one. */
type Reading = { windows: LimitWindow[]; message?: string; failures: number; at: number };

export class UsageReader {
  private readonly options: UsageOptions;
  private readonly now: () => number;
  private readonly readings = new Map<ToolId, Reading>();
  private readonly pending = new Map<ToolId, Promise<void>>();
  private closed = false;
  private tokens: RepoTokens[] = [];
  private tokensAt?: number;
  private counting?: Promise<void>;

  constructor(options: UsageOptions) { this.options = options; this.now = options.now ?? Date.now; }

  /** Starts the reads that are due, and waits for none: a CLI can take a while to answer. */
  refresh() {
    const { adapters, updates } = this.options;
    // An update replaces executables, and reading a limit would start one again.
    if (this.closed || updates.busy) return;
    for (const adapter of adapters) {
      const tool = updates.tool(adapter.id);
      if (!adapter.limits || !tool?.on || !tool.found || this.pending.has(adapter.id)) continue;
      const last = this.readings.get(adapter.id);
      if (last && this.now() - last.at < wait(last.failures)) continue;
      this.pending.set(adapter.id, this.read(adapter, tool.found).finally(() => this.pending.delete(adapter.id)));
    }
  }

  private async read(adapter: Adapter, found: Found) {
    try {
      const windows = await adapter.limits!(found, this.options.context);
      this.readings.set(adapter.id, { windows, failures: 0, at: this.now() });
    } catch (error) {
      const message = (error as Error).message.split(/\r?\n/)[0].slice(0, 200);
      const last = this.readings.get(adapter.id);
      this.readings.set(adapter.id, { windows: last?.windows ?? [], message, failures: (last?.failures ?? 0) + 1, at: this.now() });
    }
  }

  /** Resolves once no read is running a CLI. */
  async idle() { await Promise.all(this.pending.values()); }

  /** A daily update can delay even the first read. An empty or failed answer still ends that wait. */
  reading(host: SessionHost) {
    if (this.pending.has(host)) return true;
    if (this.readings.has(host)) return false;
    const tool = this.options.updates.tool(host);
    return Boolean(tool?.on && tool.found && this.options.adapters.some(adapter => adapter.id === host && adapter.limits));
  }

  /** Each tool's windows as last read. A tool the update job has not looked at yet is left out. */
  current(): ToolLimits[] {
    const now = this.now();
    return this.options.adapters.flatMap(adapter => {
      const tool = this.options.updates.tool(adapter.id);
      if (!tool || !adapter.limits) return [];
      const base = { id: adapter.id, name: adapter.name };
      if (!tool.found) return [{ ...base, state: 'missing' as const, windows: [] }];
      if (!tool.on) return [{ ...base, state: 'off' as const, windows: [] }];
      const reading = this.readings.get(adapter.id);
      if (!reading) return [];
      const windows = reading.windows.map(item => item.resetsAt !== undefined && item.resetsAt <= now
        ? { ...item, remaining: 100, resetSinceReading: true } : item);
      const state = reading.message ? 'error' as const : windows.length ? 'ok' as const : 'none' as const;
      const unknown = windows.length ? (adapter.expects ?? []).filter(({ id }) => !windows.some(item => item.id === id)).map(({ label }) => label) : [];
      return [{ ...base, state, windows, ...reading.message && { message: reading.message }, ...unknown.length && { unknown } }];
    });
  }

  /** Counts the tokens again when due; the run goes on in the background. */
  count(repos: Folder[]): Promise<void> {
    const due = this.tokensAt === undefined || this.now() - this.tokensAt >= COUNT;
    // With nothing to count, the count is done.
    if (!repos.length && this.options.tokens) this.tokensAt = this.now();
    if (this.closed || !this.options.tokens || !repos.length || !due) return this.counting ?? Promise.resolve();
    this.counting ??= this.countAll(repos, this.options.tokens).finally(() => { this.counting = undefined; });
    return this.counting;
  }

  private async countAll(repos: Folder[], read: CountTokens) {
    const since = new Date(this.now() - SPAN).toISOString();
    const counted: RepoTokens[] = [];
    // One at a time: each run reads every transcript of a project.
    for (const { folder, path } of repos) {
      const issues = new Map<string, IssueTokens>();
      const last = this.tokens.find(item => item.folder === folder);
      let error: string | undefined;
      for (const host of HOSTS) {
        if (this.closed) return;
        let found: { issue: string; input: number; output: number }[];
        try { found = parseReport(await read(path, host, since)); }
        catch (problem) {
          error = (problem as Error).message.slice(0, 200);
          // Keep what this host reported before.
          found = last?.issues.flatMap(item => item[host] ? [{ issue: item.issue, ...item[host] }] : []) ?? [];
        }
        for (const { issue, input, output } of found) {
          // A session that used nothing is not worth a row.
          if (!input && !output) continue;
          issues.set(issue, { ...issues.get(issue) ?? { issue }, [host]: { input, output } });
        }
      }
      if (issues.size || error) {
        counted.push({ folder, ...error && { error },
          issues: [...issues.values()].sort((a, b) => a.issue.localeCompare(b.issue, 'en', { numeric: true })) });
      }
    }
    this.tokens = counted;
    this.tokensAt = this.now();
  }

  async state(repos: Folder[] = []): Promise<UsageState> {
    this.refresh();
    void this.count(repos).catch(error => console.error('Dashboard tokens:', (error as Error).message));
    return { limits: this.current(), reading: HOSTS.filter(host => this.reading(host)), tokens: this.tokens, tokensAt: this.tokensAt };
  }

  async close() {
    // Closing the Codex client ends a read that waits for it, so none is waited for here.
    this.closed = true;
  }
}
