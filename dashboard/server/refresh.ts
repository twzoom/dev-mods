import { join } from 'node:path';
import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import { parseGitStatus, workState, mergeStatus, mergePr, searchArgv, parseIssues, DEFAULTS } from '../../plugins/gh-status/hooks/gh.ts';
import { GitHub, RequestFailed, slug, liveGitHub } from './github.ts';
import { prIssues } from '../ci.ts';
import { RefWatch, NotesWatch } from './watch.ts';
import type { Issue } from '../../plugins/gh-status/types/index.d.ts';
import { Sessions, claudeAgents, locate, type Place } from './sessions.ts';
import { changes, commit, push, Refused, type CommitRequest } from './git.ts';
import { localGit, output } from './conflicts.ts';
import { issueText, scan } from './flights.ts';
import type { BatchInput, Look } from './batches.ts';
import { cleanupPlan, cleanupRun, type CleanupContext } from './cleanup.ts';
import type { LiveThread } from './threads.ts';
import { Waits, type IssueWait, type OpenIssues } from './links.ts';
import { loadBaseline, readSetup, type SetupRead } from './setup.ts';
import type { ActivityLine, CiStart, ClosedPr, ConflictStart, FinishedTask, MergeResult, RepoSetup } from '../types.ts';
import { Activity } from './activity.ts';
import { CiLog, ConflictLog } from './ciLog.ts';
import type { KeepContext, Keeper, Source } from './keep.ts';
import type { MergeReady, MergeSource } from './mergeReady.ts';
import type { Repo } from './repos.ts';
import { populateTiers } from './tierNotes.ts';

/** How long GitHub may still name the commit from before an update. */
const REPLACED = 10 * 60_000;
const CHECK = 30000;
const BACKUP = 600000;
const TURN_WINDOW = 120000;
/** How long after a merge its issue is asked for: the merge workflow closes it only after the merge. */
const SETTLE = 5 * 60_000;
/** GitHub's answers for an issue that is gone. */
const GONE = [404, 410];
type RemoteData = Awaited<ReturnType<GitHub['snapshot']>>;
type LocalData = Awaited<ReturnType<typeof localState>>;
type Remote = { repo: Repo; data?: RemoteData; fetchedAt?: number; stale: boolean; attempted: number;
  checking: number; busy?: Promise<void>; again: boolean; deferred: boolean;
  /** Counts the snapshots begun, and which of them `data` is. */
  begun: number; shown: number; viewer?: string;
  lastTurn?: number; turnPending: boolean; notes: Map<number, string>;
  merged?: Map<number, number>; resolvedMerges?: Set<number>;
  /** Pull requests that left the open list and are still to be read, with the issues they belonged to. One that reads as open is asked for until `until`. */
  leaving: Map<number, { branch: string; issues: number[]; until: number }>;
  /** Per issue, its newest pull request seen to be merged or closed while the dashboard ran. */
  closed: Map<number, ClosedPr>;
  /** Issues whose pull request was merged, which the open list can still hold after they closed. `closed` is the last answer since the list
   * was last right, `unread` says that a newer one is missing. */
  settling: Map<number, { until: number; closed: boolean; unread?: boolean }>;
  finished?: FinishedTask[];
  /** What the open issues wait for, and that as of the last snapshot and read. */
  waits: Waits; blocked?: Map<number, IssueWait>; waiting?: boolean; waitAgain?: boolean };
type Local = { repo: Repo; watch: RefWatch; data?: LocalData; busy?: Promise<void>; again: boolean;
  scan?: Awaited<ReturnType<typeof scan>>; scanning?: Promise<void>; rescan?: boolean; fetch?: boolean;
  fetchFailed?: boolean; flightError?: string;
  setup?: RepoSetup; setupKey?: string; setupError?: string; setupBusy?: Promise<void>; setupAgain?: boolean };
type SetupReader = (root: string, repo: Repo, branch: string | undefined, previous?: string) => Promise<SetupRead>;

/** The templates are read each time, so a changed one is noticed. */
export const setupReader = (checkout: string): SetupReader => async (root, repo, branch, previous) =>
  readSetup(root, repo, branch, await loadBaseline(checkout), previous);

async function localState(root: string, repo: Repo) {
  const run = commandRunner(join(root, repo.folder));
  const results = await Promise.all([run(['git','-c','core.fsmonitor=false','status','-sb','--porcelain=v1']),
    run(['git','branch','-a','--format=%(refname:short)']), run(['git','rev-parse','HEAD']),
    run(['git','worktree','list','--porcelain','-z'])]);
  if (results.some(r => r.exitCode)) throw Error('Local Git state unavailable');
  return { ...parseGitStatus(results[0].stdout), branches: results[1].stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
    revision: results[2].stdout.trim(), worktrees: results[3].stdout.split('\0\0').filter(Boolean).map(record => {
      const fields = record.split('\0');
      return { folder: fields.find(f => f.startsWith('worktree '))?.slice(9),
        revision: fields.find(f => f.startsWith('HEAD '))?.slice(5),
        branch: fields.find(f => f.startsWith('branch '))?.slice(7) };
    }) };
}

type TierReader = (root: string, repo: Repo, issues: Issue[]) => Promise<void>;

export class Refresh {
  private remotes = new Map<string, Remote>();
  private locals = new Map<string, Local>();
  private notes?: NotesWatch;
  private sessions?: Sessions;
  private closed = false;
  /** The Codex threads of this dashboard, once there is something to start them. */
  threads: () => LiveThread[] = () => [];
  /** Only a live dashboard has one: it pushes by itself. */
  keeper?: Pick<Keeper, 'scanned' | 'look' | 'state'>;
  mergeReady?: Pick<MergeReady, 'state'>;
  private activity?: Activity;
  private ciLog?: CiLog;
  private conflictLog?: ConflictLog;
  private writes = new Map<string, Promise<unknown>>();
  private readonly root: string;
  readonly github: GitHub;
  private readonly now: () => number;
  private readonly readLocal: typeof localState;
  private readonly readTiers: TierReader;
  private readonly runner: typeof commandRunner;
  private readonly readSetup?: SetupReader;
  constructor(root: string, github = liveGitHub(root), now = Date.now, readLocal = localState,
    readTiers: TierReader = (root, repo, issues) => populateTiers(join(root, repo.folder), issues), runner = commandRunner,
    reader?: SetupReader) {
    this.root = root; this.github = github; this.now = now; this.readLocal = readLocal;
    this.readTiers = readTiers; this.runner = runner; this.readSetup = reader;
  }

  async start(directory: string) {
    this.activity = new Activity(directory);
    this.ciLog = new CiLog(directory);
    this.conflictLog = new ConflictLog(directory);
    this.notes = new NotesWatch(join(directory, 'events', 'pr-flow'), key => {
      const remote = this.remotes.get(key);
      if (remote) for (const note of this.notes?.notes() ?? []) {
        if (note.repo === key && note.kind === 'mockups') remote.notes.delete(note.number);
      }
      void this.refresh(key);
    });
    await this.notes.reconcile().catch(() => {});
    this.sessions = new Sessions(directory, cwd => { this.touched(cwd); }, this.now,
      claudeAgents(directory, this.now, this.runner(directory)), () => this.threads());
    await this.sessions.start();
  }

  private places(repos: Repo[]): Place[] {
    return repos.map(repo => {
      const remote = this.remotes.get(slug(repo));
      const mockups = new Map<number, NonNullable<ReturnType<GitHub['mockup']>>>();
      for (const note of this.notes?.notes() ?? []) {
        if (note.repo !== slug(repo) || note.kind !== 'mockups' || (remote?.fetchedAt ?? 0) < note.at) continue;
        const post = this.github.mockup(repo, note.number);
        if (post) mockups.set(note.number, post);
      }
      return { repo, path: join(this.root, repo.folder), worktrees: this.locals.get(repo.folder)?.data?.worktrees ?? [],
        issues: remote?.data?.issues, prs: remote?.data?.prs, fetchedAt: remote?.fetchedAt,
        stale: remote?.stale, merged: remote?.merged, closed: remote?.closed, mockups, fixes: this.ciLog?.lines(repo),
        resolves: this.conflictLog?.lines(repo) };
    });
  }

  /** A session finished or waits in `cwd`: a push or pull request is likely. */
  touched(cwd: string) {
    const { repo: folder } = locate(cwd, this.places([...this.locals.values()].map(local => local.repo)));
    const entry = folder === undefined ? undefined : this.locals.get(folder);
    if (!entry) return;
    const key = slug(entry.repo);
    const remote = this.remotes.get(key);
    if (remote) {
      remote.turnPending = true;
      this.turn(key, remote);
    }
    void this.local(entry.repo.folder);
  }

  private turn(key: string, entry: Remote) {
    if (!entry.turnPending || entry.busy || (entry.lastTurn !== undefined && this.now() - entry.lastTurn < TURN_WINDOW)) return;
    if (this.github.fraction(entry.repo.host) === 0) return;
    entry.lastTurn = this.now();
    void this.refresh(key);
  }

  async sessionList(repos: Repo[], cleared?: Parameters<Sessions['list']>[2]) {
    return this.sessions?.list(this.places(repos), this.notes?.notes(), cleared) ?? [];
  }

  session(...args: Parameters<Sessions['target']>) { return this.sessions?.target(...args); }

  /** The prompts that Claude's hook holds out to the page. */
  answerClaude(...args: Parameters<Sessions['asks']['answer']>) {
    if (!this.sessions) throw new Refused('Sessions are not read yet');
    return this.sessions.asks.answer(...args);
  }

  /** A session as the last scan listed it. */
  knownSession(...args: Parameters<Sessions['row']>) { return this.sessions?.row(...args); }

  /** The repository in a folder, as the last scan found it. */
  repo(folder: string) { return this.locals.get(folder)?.repo; }

  recordedSessions() { return this.sessions?.recorded() ?? []; }

  /** An agent was started or stopped, which `claude agents` shows before any hook does. */
  async agentsChanged() { await this.sessions?.reread(); }

  /** Whether a repository folder or a CLI has a session working. */
  working(query: Parameters<Sessions['working']>[0]) {
    return this.sessions?.working(query) ?? false;
  }

  async reconcile(repos: Repo[]) {
    if (this.closed) return;
    await this.notes?.reconcile().catch(() => {});
    if (this.closed) return;
    const folders = new Map(repos.map(repo => [repo.folder, repo]));
    for (const [folder, local] of this.locals) {
      const next = folders.get(folder);
      if (!next || slug(next) !== slug(local.repo)) { local.watch.close(); this.locals.delete(folder); }
    }
    const keys = new Set(repos.map(slug));
    for (const [key, remote] of this.remotes) if (!keys.has(key)) {
      this.github.pruneModelComments(remote.repo, new Set());
      this.remotes.delete(key);
    }
    for (const repo of repos) {
      if (this.closed) return;
      const key = slug(repo);
      if (!this.remotes.has(key)) {
        this.remotes.set(key, { repo, stale: false, attempted: 0, checking: 0, again: false, deferred: false,
          begun: 0, shown: 0, turnPending: false, notes: new Map(),
          leaving: new Map(), closed: new Map(), settling: new Map(), waits: new Waits(this.github, repo) });
        void this.activity?.load(repo);
        this.ciLog?.read(repo).catch(() => {});
        this.conflictLog?.read(repo).catch(() => {});
        void this.refresh(key);
      } else this.remotes.get(key)!.repo = repo;
      if (!this.locals.has(repo.folder)) {
        const watch = new RefWatch(join(this.root, repo.folder), () => { void this.local(repo.folder); });
        this.locals.set(repo.folder, { repo, watch, again: false });
        void this.local(repo.folder);
      }
      await this.locals.get(repo.folder)!.watch.reconcile().catch(() => {});
    }
    if (this.closed) return;
    for (const [key, remote] of this.remotes) {
      if (remote.busy) continue;
      const fraction = this.github.fraction(remote.repo.host);
      if (fraction === 0) continue;
      this.turn(key, remote);
      if (remote.busy) continue;
      const factor = fraction < .2 ? 2 : 1;
      if (remote.deferred || (fraction >= .05 && this.now() - remote.attempted >= BACKUP * factor)) {
        void this.refresh(key);
      } else if (remote.data?.pending.length || (fraction >= .05 && (remote.data?.ready?.length || this.unsettled(remote)))) {
        if (this.now() - remote.checking >= CHECK * factor) void this.poll(key, remote);
      }
    }
    for (const key of this.remotes.keys()) await this.keeper?.look(key);
  }

  async local(folder: string) {
    const entry = this.locals.get(folder);
    if (!entry || this.closed) return;
    if (entry.busy) { entry.again = true; return entry.busy; }
    entry.busy = (async () => {
      do {
        entry.again = false;
        try { entry.data = await this.readLocal(this.root, entry.repo); } catch { /* Retain last local state. */ }
      } while (entry.again && !this.closed);
    })();
    await entry.busy;
    entry.busy = undefined;
    void this.setup(folder);
    void this.branches(folder);
  }

  /** A ref notification can supersede a slow scan, but must never initiate a fetch. */
  async branches(folder: string, fetch = false) {
    const entry = this.locals.get(folder);
    if (!entry || this.closed) return;
    const key = slug(entry.repo);
    const active = () => !this.closed && this.locals.get(folder) === entry;
    entry.fetch ||= fetch;
    if (entry.scanning) { entry.rescan = true; return entry.scanning; }
    const run = localGit(join(this.root, folder));
    entry.scanning = (async () => {
      let remote = entry.scan?.remote;
      let previous = entry.scan?.flights;
      do {
        entry.rescan = false;
        const data = this.remotes.get(key)?.data;
        if (!data) return;
        const available = entry.fetch ? () => {
          if (!active()) throw Error('Checkout removed');
          this.github.assertAvailable(entry.repo.host);
        } : undefined;
        entry.fetch = false;
        try {
          const result = await scan(run, data, remote, this.now(), previous, available,
            (name, head, base) => this.github.landed(entry.repo, name, head, base, active));
          remote = result.remote;
          previous = result.flights;
          if (available) entry.fetchFailed = false;
          if (!entry.rescan) {
            entry.scan = result;
            if (!entry.fetchFailed) entry.flightError = undefined;
          }
        } catch {
          if (available) entry.fetchFailed = true;
          entry.flightError = 'Could not check branch conflicts' + (entry.scan ? ' · showing the last result' : '');
        }
      } while (entry.rescan && active());
    })();
    await entry.scanning;
    entry.scanning = undefined;
    if (active() && entry.scan && !entry.flightError) void this.keeper?.scanned(key);
  }

  private keeping(key: string): KeepContext | undefined {
    const data = this.remotes.get(key)?.data;
    const locals = [...this.locals.values()].filter(local => slug(local.repo) === key && local.data);
    if (!data?.defaultBranch || !locals.length) return;
    const base = data.defaultBranch;
    const scan = locals.some(local => local.flightError) ? undefined : locals[0].scan;
    const main = scan?.remote.get(base);
    return { repo: locals[0].repo, base, prs: data.prs, checkouts: locals.map(({ repo, data }) =>
      ({ folder: repo.folder, path: join(this.root, repo.folder), worktrees: data!.worktrees })),
      scan: main ? { main, conflicts: new Set(scan!.flights.conflicts.filter(({ branches }) => branches[0] === base)
        .map(({ branches }) => branches[1].replace(/^origin\//, ''))) } : undefined };
  }

  /** What branch updates and Merge ready work with. */
  source(sleep: Source['sleep'] = ms => new Promise(done => { setTimeout(done, ms).unref(); })): MergeSource {
    return {
      context: key => this.keeping(key), github: this.github, closed: () => this.closed, sleep,
      sessions: async fresh => (fresh ? await this.presence() : this.sessions?.known()) ?? { places: [], stopped: [], fresh: false },
      serial: (key, run) => this.serial(key, run),
      refreshed: key => this.reread(key),
      log: (repo, line) => this.log(repo, line),
      held: async (repo, line) => { await this.activity?.once(repo, { ...line, v: 1, at: this.now(), kind: 'held', via: 'update' }); },
      merge: (repo, number, head, hold, via = 'merge-ready') => this.merge(repo, number, head, via, hold),
      replaced: (repo, number, head) => this.activity?.lines(repo).some(line =>
        line.kind === 'update' && line.pr === number && line.head === head && line.at > this.now() - REPLACED) ?? false,
      made: (repo, number, commit) => this.activity?.lines(repo).some(line =>
        line.kind === 'update' && line.pr === number && line.commit === commit) ?? false,
    };
  }

  /** What a batch is ordered from, read from GitHub after this call; nothing when that did not work. */
  async batchInput(repo: Repo): Promise<BatchInput | undefined> {
    const key = slug(repo);
    const data = await this.reread(key) ? this.remotes.get(key)?.data : undefined;
    if (!data?.defaultBranch) return;
    const commit = this.locals.get(repo.folder)?.scan?.remote.get(data.defaultBranch) ?? `refs/remotes/origin/${data.defaultBranch}`;
    let tracked: string[];
    try {
      const run = localGit(join(this.root, repo.folder));
      tracked = output(await run(['ls-tree', '-r', '--name-only', '-z', commit])).split('\0').filter(Boolean);
    } catch { throw new Refused(`Could not list the files on ${data.defaultBranch}. Try again in a moment`); }
    return { issues: data.issues.map(issue => ({ number: issue.number, title: issue.title, text: issueText(data, issue) })),
      prs: new Set(data.prs.map(pr => pr.number)), links: data.issueLinks, tracked };
  }

  /** The sessions after asking `claude agents` again. */
  async look(): Promise<Look> {
    const presence = await this.presence();
    return { read: presence?.fresh ?? false, sessions: await this.sessionList([...this.locals.values()].map(local => local.repo)) };
  }

  /** Whether `claude agents` has answered yet. */
  agentsRead() { return this.sessions?.known().fresh ?? false; }

  private presence() {
    return this.sessions?.presence(this.places([...this.locals.values()].map(local => local.repo)), this.notes?.notes());
  }

  /** Branch updates and merges of one repository, one at a time. */
  private serial<T>(key: string, run: () => Promise<T>): Promise<T> {
    const turn = (this.writes.get(key) ?? Promise.resolve()).then(run);
    this.writes.set(key, turn.catch(() => {}));
    return turn;
  }

  private async log(repo: Repo, line: Omit<ActivityLine, 'v' | 'at'>) {
    await this.activity?.add(repo, { v: 1, at: this.now(), ...line });
  }

  /** The automatic CI starts of a repository, read from its log first. */
  async ciStarts(repo: Repo) { return await this.ciLog?.read(repo) ?? []; }

  async recordCiStart(repo: Repo, line: CiStart) { await this.ciLog?.add(repo, line); }

  /** The same for conflicts. */
  async conflictStarts(repo: Repo) { return await this.conflictLog?.read(repo) ?? []; }

  async recordConflictStart(repo: Repo, line: ConflictStart) { await this.conflictLog?.add(repo, line); }

  /** Read the setup again when the main branch or what it is compared with has changed. */
  async setup(folder: string) {
    const entry = this.locals.get(folder);
    const read = this.readSetup;
    if (!entry || !read || this.closed) return;
    if (entry.setupBusy) { entry.setupAgain = true; return entry.setupBusy; }
    entry.setupBusy = (async () => {
      do {
        entry.setupAgain = false;
        const branch = this.remotes.get(slug(entry.repo))?.data?.defaultBranch;
        try {
          const found = await read(this.root, entry.repo, branch, entry.setupKey);
          entry.setupKey = found.key;
          if (found.setup) entry.setup = found.setup;
          entry.setupError = undefined;
        } catch (error) {
          // Retain the last setup; no key, so the next change reads again.
          entry.setupKey = undefined;
          entry.setupError = (error as Error).message;
        }
      } while (entry.setupAgain && !this.closed);
    })();
    await entry.setupBusy;
    entry.setupBusy = undefined;
  }

  /** Waits for a snapshot that begins after this call: one under way, or a check poll, may have missed what just changed. */
  private async reread(key: string) {
    const entry = this.remotes.get(key);
    if (!entry) return false;
    const before = entry.begun;
    const active = () => !this.closed && this.remotes.get(key) === entry;
    while (entry.begun === before && active() && this.github.fraction(entry.repo.host) > 0) await this.refresh(key);
    return active() && entry.shown > before && !entry.stale;
  }

  async refresh(key: string) {
    const entry = this.remotes.get(key);
    if (!entry || this.closed) return;
    if (entry.busy) { entry.again = true; return entry.busy; }
    const active = () => !this.closed && this.remotes.get(key) === entry;
    if (this.github.fraction(entry.repo.host) === 0) { entry.deferred = true; return; }
    entry.busy = (async () => {
      do {
        entry.again = false;
        entry.deferred = false;
        if (entry.turnPending) entry.lastTurn = this.now();
        entry.turnPending = false;
        entry.attempted = this.now();
        const begun = ++entry.begun;
        try {
          const data = await this.github.snapshot(entry.repo, active);
          if (!active()) return;
          for (const note of this.notes?.notes() ?? []) {
            if (note.repo !== key || note.kind !== 'pr-merged' || entry.resolvedMerges?.has(note.number)) continue;
            try {
              const merged = await this.github.mergedIssues(entry.repo, note.number, active);
              entry.merged ??= new Map();
              for (const issue of merged) entry.merged.set(issue.number, Math.max(entry.merged.get(issue.number) ?? 0, issue.at));
              if (merged.length) (entry.resolvedMerges ??= new Set()).add(note.number);
            } catch { /* Retry on the next refresh. */ }
          }
          await this.leaving(entry, data.prs, active);
          const listed = new Set(data.issues.map(issue => issue.number));
          for (const [number, item] of entry.settling) if (!listed.has(number)) {
            // The list has caught up: if it holds the issue again, that was reopened.
            item.closed = item.unread = false;
            if (this.now() >= item.until) entry.settling.delete(number);
          }
          const done = await this.settle(entry, listed, active);
          if (done.size) data.issues = data.issues.filter(issue => !done.has(issue.number));
          if (data.issues.length || entry.notes.size) {
            try {
              await this.enrich(entry, data.issues, active);
            } catch { /* Optional hints must not hide issues. */ }
          }
          entry.finished = await this.github.finished(entry.repo, active).catch(() => entry.finished);
          // Merge ready takes only this account's pull requests, and the next issue is not someone else's.
          if (data.prs.length || data.issues.some(issue => issue.assignees?.length)) entry.viewer = await this.github.viewer(entry.repo).catch(() => entry.viewer);
          if (!active()) return;
          this.github.assertAvailable(entry.repo.host);
          entry.data = data; entry.shown = begun;
          entry.blocked = entry.waits.view(this.open(data));
          entry.fetchedAt = this.now(); entry.stale = false; entry.checking = this.now();
        } catch {
          entry.stale = true;
          if (this.github.fraction(entry.repo.host) === 0) { entry.deferred = true; return; }
        }
      } while (entry.again && active());
    })();
    await entry.busy;
    entry.busy = undefined;
    if (!entry.stale && active()) void this.readWaits(entry, active);
    // The default branch may be known only now.
    for (const local of this.locals.values()) if (slug(local.repo) === key) {
      void this.setup(local.repo.folder);
      if (!entry.stale) void this.branches(local.repo.folder, true);
    }
  }

  private open(data: RemoteData): OpenIssues {
    return { issues: data.issues.map(issue => ({ number: issue.number, text: issueText(data, issue) })),
      prs: new Set(data.prs.map(pr => pr.number)), links: data.issueLinks };
  }

  /** Reads what the issues wait for after the snapshot is shown, as each takes a request. */
  private async readWaits(entry: Remote, active: () => boolean) {
    if (entry.waiting) { entry.waitAgain = true; return; }
    entry.waiting = true;
    do {
      entry.waitAgain = false;
      await entry.waits.refresh(this.open(entry.data!), () => active() && this.github.fraction(entry.repo.host) >= .05);
      entry.blocked = entry.waits.view(this.open(entry.data!));
    } while (entry.waitAgain && active());
    entry.waiting = false;
  }

  /** A pull request that left the open list was merged or closed: it is read once to tell which. */
  private async leaving(entry: Remote, now: RemoteData['prs'], active: () => boolean) {
    const open = new Set(now.map(pr => pr.number));
    // Nothing is known of the first snapshot's predecessor, so nothing leaves then.
    for (const pr of entry.data?.prs ?? []) {
      const issues = open.has(pr.number) ? [] : prIssues(entry.repo, pr);
      if (issues.length) entry.leaving.set(pr.number, { branch: pr.branch, issues, until: this.now() + SETTLE });
    }
    for (const [number, { branch, issues, until }] of entry.leaving) {
      if (open.has(number)) { entry.leaving.delete(number); continue; }
      if (!active()) return;
      try {
        const pull = await this.github.pull(entry.repo, number);
        // This answer can be behind the list.
        if (pull.open && this.now() < until) continue;
        // Open after all: it was only left off the list.
        if (!pull.open) {
          const line = { pr: number, branch, merged: Boolean(pull.commit), at: pull.closedAt ?? this.now() };
          for (const issue of issues) {
            if ((entry.closed.get(issue)?.at ?? 0) <= line.at) entry.closed.set(issue, line);
            if (line.merged) entry.settling.set(issue, { until: this.now() + SETTLE, closed: false });
          }
        }
        entry.leaving.delete(number);
      } catch { /* Read again on the next poll or refresh. */ }
    }
  }

  /** The issues of merged pull requests to ask about at a poll: those still shown and those whose last read failed. */
  private toAsk(entry: Remote) {
    const shown = new Set(entry.data?.issues.map(issue => issue.number));
    return { shown, ask: new Set([...entry.settling].filter(([number, item]) => item.unread || shown.has(number)).map(([number]) => number)) };
  }

  /** Whether a poll has something to ask about merged pull requests. */
  private unsettled(entry: Remote) { return entry.leaving.size > 0 || this.toAsk(entry).ask.size > 0; }

  /** Asks again what is not known yet about merged pull requests, and tells whether the issues shown are wrong. */
  private async resettle(entry: Remote, active: () => boolean) {
    await this.leaving(entry, entry.data!.prs, active);
    const { shown, ask } = this.toAsk(entry);
    const done = await this.settle(entry, ask, active);
    return [...ask].some(number => shown.has(number) === done.has(number));
  }

  /**
   * GitHub's list of open issues can be behind, so an issue in it whose pull request was merged is asked for by itself.
   * Returns those of `listed` that are closed. One that can't be read keeps its last answer.
   */
  private async settle(entry: Remote, listed: Set<number>, active: () => boolean) {
    const { repo, settling } = entry;
    const done = new Set<number>();
    for (const [number, item] of settling) {
      if (!listed.has(number)) continue;
      const over = this.now() >= item.until;
      item.unread = true;
      if (active() && this.github.fraction(repo.host) >= .05) {
        try {
          item.closed = !await this.github.isOpen(repo, `${repo.owner}/${repo.name}`, number);
          item.unread = false;
          // As long as the list is wrong, the issue is asked for.
          if (over && !item.closed) settling.delete(number);
        } catch (error) {
          if (over && !item.closed && error instanceof RequestFailed && GONE.includes(error.status)) settling.delete(number);
        }
      }
      if (item.closed) done.add(number);
    }
    return done;
  }

  private async enrich(entry: Remote, issues: Issue[], active: () => boolean) {
    const open = new Set(issues.map(issue => issue.number));
    this.github.pruneModelComments(entry.repo, open);
    for (const number of entry.notes.keys()) if (!open.has(number)) entry.notes.delete(number);
    // A pending mockup needs its comments however old its issue is; a failed read is tried again next time.
    const mockups = new Set((this.notes?.notes() ?? [])
      .filter(note => note.repo === slug(entry.repo) && note.kind === 'mockups').map(note => note.number));
    for (const issue of issues.filter((item, index) => index < 1000 || mockups.has(item.number))) {
      if (!active()) return;
      if (issue.updatedAt && entry.notes.get(issue.number) === issue.updatedAt) continue;
      try {
        await this.github.readComments(entry.repo, issue.number, active);
        if (issue.updatedAt) entry.notes.set(issue.number, issue.updatedAt);
      } catch {
        this.github.assertAvailable(entry.repo.host);
      }
    }
    if (issues.length) await this.readTiers(this.root, entry.repo, issues);
  }

  private async poll(key: string, entry: Remote) {
    entry.checking = this.now();
    let finished = false;
    const active = () => !this.closed && this.remotes.get(key) === entry;
    entry.busy = (async () => {
      const { pending, ready } = entry.data!;
      try {
        const wrong = this.unsettled(entry) && this.github.fraction(entry.repo.host) >= .05 && await this.resettle(entry, active);
        // A failed short poll needs a complete snapshot to mark the repo current again.
        if (entry.stale && ready?.length && this.github.fraction(entry.repo.host) >= .05) finished = true;
        else if (pending.length) finished = !await this.github.checks(entry.repo, pending, active);
        if (!finished && ready?.length && this.github.fraction(entry.repo.host) >= .05) {
          finished = await this.github.readyChanged(entry.repo, ready, active);
        }
        finished ||= wrong;
      }
      catch { entry.stale = true; if (this.github.fraction(entry.repo.host) === 0) entry.deferred = true; }
    })();
    await entry.busy;
    entry.busy = undefined;
    if (active() && (finished || entry.again)) void this.refresh(key);
  }

  async action<T>(repo: Repo, run: () => Promise<T>): Promise<T> {
    try { return await run(); }
    finally { void this.refresh(slug(repo)); void this.local(repo.folder); }
  }

  private work(repo: Repo, issues: Issue[]) {
    const data = this.remotes.get(slug(repo))?.data;
    const snap = { prs: data?.prs ?? [], branches: this.locals.get(repo.folder)?.data?.branches ?? [],
      hasStatuses: data?.hasStatuses ?? false };
    const warnings = this.locals.get(repo.folder)?.scan?.warnings;
    const blocked = this.remotes.get(slug(repo))?.blocked;
    return issues.map(issue => ({ ...issue, ...workState(issue, snap), overlaps: warnings?.get(issue.number), ...blocked?.get(issue.number) }));
  }

  /** Merges the pull request as long as `head` is still its newest commit and `hold`, asked right before, gives no reason not to. */
  merge(repo: Repo, number: number, head: string, via: 'button' | 'merge-ready' = 'button',
    hold?: () => Promise<string | undefined>): Promise<MergeResult & { held?: string }> {
    this.github.assertAvailable(repo.host);
    const run = this.runner(join(this.root, repo.folder));
    return this.action(repo, () => this.serial(slug(repo), async () => {
      const branch = this.remotes.get(slug(repo))?.data?.prs.find(pr => pr.number === number)?.branch ?? '';
      const held = await hold?.();
      if (held) return { merged: false, message: held, held };
      const result = await mergePr(args => {
        this.github.assertAvailable(repo.host);
        return run(args);
      }, number, DEFAULTS.mergeMethod, DEFAULTS.deleteBranch, head);
      const after = await this.github.pull(repo, number).catch(() => undefined);
      // The merge can land and gh still fail to confirm it.
      if (result.merged || (after?.commit && after.head === head)) {
        await this.log(repo, { kind: 'merge', via, branch, pr: number, head, commit: after?.commit });
        return { merged: true, message: `Merged #${number}` };
      }
      if (after?.open && after.head !== head) {
        return { merged: false, message: `#${number} changed since it was checked. Check it and merge again.` };
      }
      return result;
    }));
  }

  async search(repo: Repo, query: string) {
    this.github.assertAvailable(repo.host);
    const result = await this.runner(join(this.root, repo.folder))(searchArgv(query));
    if (result.exitCode || result.isStdoutTruncated) throw Error('GitHub search failed');
    const remote = this.remotes.get(slug(repo));
    const open = remote?.data?.issues ?? [];
    // Search results carry no status or tier notes: take the open list's entry. They can be behind like that list.
    return this.work(repo, parseIssues(result.stdout).filter(found => !remote?.settling.get(found.number)?.closed)
      .map(found => open.find(o => o.number === found.number) ?? found));
  }

  changes(repo: Repo) { return changes(join(this.root, repo.folder), repo.folder); }

  commit(repo: Repo, request: CommitRequest) {
    return this.action(repo, () => commit(join(this.root, repo.folder), repo.folder, request));
  }

  push(repo: Repo, request: { head: string }) {
    return this.action(repo, () => push(join(this.root, repo.folder), repo.folder, request));
  }

  private cleaning(repo: Repo): CleanupContext {
    const path = join(this.root, repo.folder);
    return { path, folder: repo.folder, owner: repo.owner, name: repo.name,
      open: this.remotes.get(slug(repo))?.data?.prs.map(pr => pr.branch) ?? [],
      // py-flow's cleanup fetches, pushes and pulls, which takes longer than the default.
      run: args => {
        if (args[0] === 'gh' || args[0] === 'uv') this.github.assertAvailable(repo.host);
        return this.runner(path, undefined, 5 * 60_000)(args);
      },
      sessions: async () => await this.presence() ?? { places: [], stopped: [], fresh: false } };
  }

  cleanupPlan(repo: Repo) {
    this.github.assertAvailable(repo.host);
    return cleanupPlan(this.cleaning(repo));
  }

  /** `removed` hears of each session that is gone. */
  cleanupRun(repo: Repo, ids: string[], removed?: CleanupContext['removed']) {
    this.github.assertAvailable(repo.host);
    return this.action(repo, async () => {
      try { return await cleanupRun({ ...this.cleaning(repo), removed }, ids); }
      finally { await this.agentsChanged(); }
    });
  }

  state(repos: Repo[]) {
    const hosts = [...new Set([...repos.map(repo => repo.host), ...this.github.pausedHosts()])];
    return { budgets: this.github.budgets(hosts), pauses: Object.fromEntries(hosts.flatMap(host => {
      const until = this.github.pausedUntil(host);
      return until ? [[host, until]] : [];
    })), repos: repos.map(repo => {
      const remote = this.remotes.get(slug(repo));
      const entry = this.locals.get(repo.folder);
      const local = entry?.data;
      const data = remote?.data;
      const prs = data?.prs.map(pr => ({ ...pr, merge: mergeStatus(pr) }));
      // Until the branch moves on, the machine it is worked on is a merge behind.
      const pull = prs?.filter(pr => this.activity?.lines(repo).some(line => line.via === 'github' && line.commit === pr.head))
        .map(pr => ({ branch: pr.branch, pr: pr.number }));
      return { ...repo, ...local, defaultBranch: data?.defaultBranch, viewer: remote?.viewer, runs: data?.runs, prs,
        issues: data && this.work(repo, data.issues), finished: remote?.finished,
        flights: entry?.scan?.flights, flightError: entry?.flightError,
        flightPending: Boolean(entry?.scanning || (data && !entry?.scan && !entry?.flightError)),
        fetchedAt: remote?.fetchedAt, stale: remote?.stale ?? false,
        setup: entry?.setup, setupError: entry?.setupError,
        activity: this.activity?.recent(repo), mergeStopped: this.activity?.stopped(repo),
        keeping: this.keeper && { ...this.keeper.state(slug(repo)), pull: pull ?? [] },
        mergeRun: this.mergeReady?.state(slug(repo)) };
    }) };
  }

  close() {
    this.closed = true; this.notes?.close(); this.sessions?.close();
    for (const local of this.locals.values()) local.watch.close();
    this.locals.clear(); this.remotes.clear();
  }
}
