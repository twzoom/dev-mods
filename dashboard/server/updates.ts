/** The job that keeps the agent CLIs and their dev-mods plugins current while the dashboard is open. */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { compareVersions, detect, findExecutable, type Adapter, type Context, type Found, type Run, type System } from './agents.ts';
import { gitDirectories, parseRepo } from './repos.ts';
import { GitHub, liveGitHub } from './github.ts';
import type { Runner } from '../../plugins/gh-status/hooks/gh.ts';
import { loadSettings, saveSettings, type Settings } from './settings.ts';
import type { PluginState, ToolId, ToolRow, ToolsState, UpdateRecord } from '../types.ts';

/** Adds what failed to a record. */
function fail(record: UpdateRecord, problem: string) {
  record.ok = false;
  record.error = [record.error, problem].filter(Boolean).join('; ');
}

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** The first run turns on every CLI it finds. */
export async function fillAgents(directory: string, checkout: string, found: ToolId[]) {
  const settings = await loadSettings(directory, checkout);
  if (Object.keys(settings.agents).length || !found.length) return;
  const agents = Object.fromEntries(found.map(id => [id, { enabled: true }]));
  await saveSettings(directory, { ...settings, agents }, checkout);
}

const enabled = (settings: Settings, id: ToolId) =>
  (settings.agents[id] as { enabled?: boolean } | undefined)?.enabled === true;

/** Runs `setup/update.py` for the plugins of these CLIs, or as `just update` does for every one on PATH; returns what failed, per CLI. */
export function pluginStep(checkout: string, run: Run, system: System) {
  return async (only?: ToolId[]): Promise<Partial<Record<ToolId, string>>> => {
    const tools = only ?? ['claude', 'codex', 'antigravity'] as const;
    const uv = findExecutable('uv', system);
    const failed = (text: string) => Object.fromEntries(tools.map(id => [id, text]));
    if (!uv) return failed('uv was not found on PATH');
    const result = await run([uv, 'run', '--no-project', '--python', '>=3.14', join(checkout, 'setup', 'update.py'),
      ...(only ?? []).flatMap(id => ['--tool', id])]);
    if (!result.exitCode) return {};
    const lines = result.stderr.split(/\r?\n/);
    const errors = Object.fromEntries(tools.flatMap(id => {
      const line = lines.find(item => item.startsWith(`${id}: `));
      return line ? [[id, line.slice(id.length + 2, 300)]] : [];
    }));
    return Object.keys(errors).length ? errors
      : failed((lines.filter(Boolean).pop() ?? `update.py exited ${result.exitCode}`).slice(0, 300));
  };
}

/** The plugin versions on main of the checkout's own repository on GitHub. */
export function publishedReader(checkout: string, enterpriseHosts: () => Promise<string[]>,
  github: GitHub = liveGitHub(dirname(checkout)), run?: () => Runner) {
  return async (): Promise<Record<string, string>> => {
    const config = await readFile(join((await gitDirectories(checkout)).common, 'config'), 'utf8');
    const url = /\[remote\s+"origin"\][^[]*?\burl\s*=\s*(\S+)/i.exec(config)?.[1];
    const repo = url && parseRepo(basename(checkout), url, await enterpriseHosts());
    if (!repo) throw new Error('The checkout has no GitHub origin');
    const market = JSON.parse(await github.file(repo, '.claude-plugin/marketplace.json', 'main', undefined, run));
    const rows: [string, string][] = [];
    for (const plugin of market.plugins) {
      if (typeof plugin.source !== 'string') continue;
      const path = `${plugin.source.replace(/^\.\//, '')}/.claude-plugin/plugin.json`;
      rows.push([plugin.name, JSON.parse(await github.file(repo, path, 'main', undefined, run)).version]);
    }
    return Object.fromEntries(rows);
  };
}

export function pluginState(installed: Record<string, string> | undefined,
  published: Record<string, string> | undefined): { state: PluginState; detail?: string } {
  const names = Object.keys(installed ?? {}).filter(name => published?.[name] !== undefined);
  if (!names.length) return { state: 'unknown' };
  const differs = names.filter(name => installed![name] !== published![name]);
  return differs.length ? {
    state: 'differs', detail: differs.map(name => `${name} ${installed![name]}, main has ${published![name]}`).join('; '),
  } : { state: 'match' };
}

export type UpdatesOptions = {
  /** The dashboard's data folder. */
  directory: string; checkout: string; adapters: Adapter[]; context: Context;
  working: (host: 'claude' | 'codex') => boolean;
  /** Without `tools` for every CLI on PATH. */
  plugins: (tools?: ToolId[]) => Promise<Partial<Record<ToolId, string>>>;
  published: () => Promise<Record<string, string>>;
  /** Resolves once nothing else is running a CLI. */
  idle?: () => Promise<void>;
  now?: () => number;
  /** How often a restart looks whether it can go on. */
  poll?: number;
};

/** The dashboard's own checkout and process, which Update all brings up to date as well. */
export type Own = {
  pull: () => Promise<{ before: string; after: string }>;
  build: () => Promise<unknown>;
  /** What a restart would cut off now. */
  waits: () => string | undefined;
  /** Replaces this process by one from the checkout as it is then. */
  restart: () => Promise<void>;
};

type Seen = { found?: Found; installed?: Record<string, string> };

export class Updates {
  private readonly options: UpdatesOptions;
  private readonly now: () => number;
  private records: UpdateRecord[] = [];
  private settings?: Settings;
  private readonly seen = new Map<ToolId, Seen>();
  private published?: Record<string, string>;
  private readonly retries = new Map<ToolId, number>();
  /** Without it, Update all leaves the checkout alone and nothing restarts. */
  own?: Own;
  private restarting?: ToolsState['restart'];
  private running?: { current?: ToolId; pending: ToolId[] };
  private lastFull = 0;
  private lastRead = 0;
  private reading?: Promise<void>;
  private error = '';
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(options: UpdatesOptions) { this.options = options; this.now = options.now ?? Date.now; }

  private get log() { return join(this.options.directory, 'updates.jsonl'); }

  /** Reads the log, fills `agents` on the first run and catches up a missed day. */
  async start() {
    await this.load();
    this.settings = await loadSettings(this.options.directory, this.options.checkout);
    await this.refresh();
    await fillAgents(this.options.directory, this.options.checkout,
      this.options.adapters.filter(adapter => this.seen.get(adapter.id)?.found).map(adapter => adapter.id));
    this.settings = await loadSettings(this.options.directory, this.options.checkout);
    if (this.closed) return;
    this.timer = setInterval(() => { void this.tick(); }, 60_000);
    void this.tick();
  }

  async load() {
    let text = '';
    try { text = await readFile(this.log, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.records = text.split('\n').flatMap(line => {
      try {
        const record = JSON.parse(line) as UpdateRecord;
        return record.v === 1 && typeof record.tool === 'string' && typeof record.at === 'number' ? [record] : [];
      } catch { return []; }
    }).slice(-500);
    this.lastFull = Math.max(0, ...this.records.filter(record => record.full).map(record => record.at));
    for (const adapter of this.options.adapters) {
      const last = this.last(adapter.id);
      if (last?.skipped) this.retries.set(adapter.id, last.at + HOUR);
    }
  }

  private last(id: UpdateRecord['tool'], ran = false) {
    return this.records.findLast(record => record.tool === id && !(ran && record.skipped));
  }

  /** Reads every CLI's version and plugins, and the versions on main; one read at a time. */
  refresh(): Promise<void> {
    this.reading ??= this.read().finally(() => { this.reading = undefined; });
    return this.reading;
  }

  private async read() {
    this.lastRead = this.now();
    for (const adapter of this.options.adapters) {
      const found = await detect(adapter, this.options.context);
      let installed: Record<string, string> | undefined;
      if (found) {
        const result = await this.options.context.run([found.path, ...adapter.installedPlugins.args]);
        try { if (!result.exitCode) installed = adapter.installedPlugins.parse(result.stdout); }
        catch { /* An unreadable list leaves the plugins unknown. */ }
      }
      this.seen.set(adapter.id, { found, installed });
    }
    try { this.published = await this.options.published(); }
    catch (error) { console.error('Dashboard plugin versions:', (error as Error).message); }
  }

  /** Runs the daily job when a day has passed, else the retries that are due. */
  async tick() {
    if (this.running || this.restarting || this.reading || this.closed) return;
    try {
      this.settings = await loadSettings(this.options.directory, this.options.checkout);
      if (this.now() - this.lastFull >= DAY) await this.run({ trigger: 'daily' });
      else {
        const due = [...this.retries].filter(([, at]) => at <= this.now()).map(([id]) => id);
        if (due.length) await this.run({ tools: due, trigger: 'daily' });
        else if (this.now() - this.lastRead >= HOUR) await this.refresh();
      }
      this.error = '';
    } catch (error) {
      this.error = (error as Error).message;
      console.error('Dashboard updates:', this.error);
    }
  }

  async run({ tools, trigger }: { tools?: ToolId[]; trigger: UpdateRecord['trigger'] }) {
    if (this.running || this.restarting) return;
    this.running = { pending: [] };
    // Only the owner's Update all restarts the dashboard, never the daily run.
    const own = tools || trigger !== 'manual' ? undefined : this.own;
    let ready = false;
    try {
      // A read runs the CLIs, and Windows cannot replace a running executable.
      await this.reading;
      await this.options.idle?.();
      // First, so that everything after it runs what main has now.
      const pulled = own && await this.pull(own);
      this.settings = await loadSettings(this.options.directory, this.options.checkout);
      const targets = this.options.adapters.filter(adapter =>
        enabled(this.settings!, adapter.id) && (!tools || tools.includes(adapter.id)));
      for (const id of tools ?? this.options.adapters.map(adapter => adapter.id)) this.retries.delete(id);
      if (!tools) this.lastFull = this.now();
      const records: UpdateRecord[] = [];
      const updated: ToolId[] = [];
      this.running.pending = targets.map(adapter => adapter.id);
      for (const adapter of targets) {
        this.running = { current: adapter.id, pending: this.running.pending.filter(id => id !== adapter.id) };
        const base = { v: 1 as const, at: this.now(), trigger, tool: adapter.id, ...!tools && { full: true } };
        if (adapter.host && this.options.working(adapter.host)) {
          this.retries.set(adapter.id, this.now() + HOUR);
          records.push({ ...base, ok: false, skipped: 'a session is working' });
          continue;
        }
        const before = await detect(adapter, this.options.context);
        if (!before) continue;
        let error: string | undefined;
        try { await adapter.update(before, this.options.context); }
        catch (problem) { error = (problem as Error).message; }
        const after = await detect(adapter, this.options.context);
        if (!after) error ??= 'it no longer answers after the update';
        else if (compareVersions(after.version, before.version) < 0) {
          error = `downgraded from ${before.version} to ${after.version}`;
        }
        records.push({ ...base, before: before.version, after: after?.version, ok: !error, ...error && { error } });
        updated.push(adapter.id);
      }
      this.running = { pending: [], step: 'plugins' };
      if (updated.length || own) {
        // A working session holds up the update of its CLI, but not the one of its plugins.
        const failed = await this.options.plugins(own ? undefined : updated);
        for (const record of records) {
          const problem = !record.skipped && failed[record.tool as ToolId];
          if (!problem) continue;
          fail(record, `plugins: ${problem}`);
          delete failed[record.tool as ToolId];
        }
        // What is left belongs to CLIs that were skipped or are off.
        if (pulled) for (const [problem, rows] of Map.groupBy(Object.entries(failed), ([, text]) => text)) {
          fail(pulled, `plugins of ${rows.map(([id]) => id).join(', ')}: ${problem}`);
        }
      }
      if (own && pulled) {
        this.running = { pending: [], step: 'build' };
        // Built while this one still runs: a page that can't be built must not leave the owner without a dashboard.
        if (pulled.after) await own.build().then(() => { ready = true; },
          error => fail(pulled, `${(error as Error).message}, so the dashboard was not restarted`));
        records.push(pulled);
      }
      if (records.length) {
        this.records.push(...records);
        await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
        await appendFile(this.log, records.map(record => JSON.stringify(record) + '\n').join(''), { mode: 0o600 });
      }
      await this.refresh();
    } finally { this.running = undefined; }
    if (own && ready) await this.restart(own);
  }

  private async pull(own: Own): Promise<UpdateRecord> {
    this.running = { pending: [], step: 'pull' };
    const base = { v: 1 as const, at: this.now(), trigger: 'manual' as const, tool: 'dev-mods' as const, full: true };
    try { return { ...base, ...await own.pull(), ok: true }; }
    catch (error) { return { ...base, ok: false, error: `git pull: ${(error as Error).message}` }; }
  }

  /** Waits until a restart cuts nothing off, then hands over to the new dashboard. */
  private async restart(own: Own) {
    this.restarting = { since: this.now() };
    try {
      for (let waits = own.waits(); waits; waits = own.waits()) {
        this.restarting = { since: this.now(), waits };
        await setTimeout(this.options.poll ?? 1000);
        if (this.closed) return;
      }
      this.restarting = { since: this.now() };
      await own.restart();
    } finally { this.restarting = undefined; }
  }

  /** Whether this CLI is being replaced right now. */
  updating(id: ToolId): boolean { return this.running?.current === id; }

  /** Starts a run the owner asked for, without waiting for it. */
  async request(tool?: string): Promise<{ status: 202 | 400 | 409; message: string }> {
    const busy = { status: 409 as const, message: 'An update is already running' };
    if (this.restarting) return { status: 409, message: 'The dashboard is about to restart' };
    if (this.running) return busy;
    await this.reading;
    const settings = await loadSettings(this.options.directory, this.options.checkout);
    const adapter = this.options.adapters.find(item => item.id === tool);
    if (tool !== undefined && !(adapter && enabled(settings, adapter.id) && this.seen.get(adapter.id)?.found)) {
      return { status: 400, message: 'That tool is not installed or is turned off' };
    }
    if (this.running) return busy;
    this.run({ tools: adapter && [adapter.id], trigger: 'manual' }).catch(error => {
      this.error = (error as Error).message;
      console.error('Dashboard update:', this.error);
    });
    return { status: 202, message: 'Update started' };
  }

  /** Whether an update is running, so nothing else may start a CLI. */
  get busy() { return Boolean(this.running); }

  /** What the last read found of one CLI; nothing before it. */
  tool(id: ToolId): { found?: Found; on: boolean } | undefined {
    const seen = this.seen.get(id);
    return seen && { found: seen.found, on: Boolean(this.settings && enabled(this.settings, id)) };
  }

  state(): ToolsState {
    // Until every CLI has been read, none is called missing.
    const read = this.seen.size === this.options.adapters.length ? this.options.adapters : [];
    const rows: ToolRow[] = read.map(adapter => {
      const { found, installed } = this.seen.get(adapter.id) ?? {};
      const state = !found ? 'missing' : this.settings && enabled(this.settings, adapter.id) ? 'on' : 'off';
      const ran = this.last(adapter.id, true);
      return {
        id: adapter.id, name: adapter.name, state, version: found?.version, install: found?.install,
        // A CLI that cannot be updated has no failure left to fix.
        last: this.last(adapter.id), ...state === 'on' && ran && !ran.ok && { failure: ran },
        retryAt: this.retries.get(adapter.id), plugins: pluginState(installed, this.published),
      };
    });
    return {
      rows, running: this.running, ...this.own && { own: { last: this.last('dev-mods') } }, restart: this.restarting, error: this.error || undefined,
      nextRun: this.lastFull ? this.lastFull + DAY : undefined,
    };
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.all(this.options.adapters.map(adapter => (adapter as { close?: () => Promise<void> }).close?.()));
  }
}
