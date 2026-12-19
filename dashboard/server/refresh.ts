import { join } from 'node:path';
import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import { parseGitStatus, workState } from '../../plugins/gh-status/hooks/gh.ts';
import { GitHub, slug, liveGitHub } from './github.ts';
import { RefWatch, NotesWatch } from './watch.ts';
import { Sessions, locate, type Place } from './sessions.ts';
import type { Repo } from './repos.ts';

const CHECK = 30000;
const BACKUP = 600000;
type RemoteData = Awaited<ReturnType<GitHub['snapshot']>>;
type LocalData = Awaited<ReturnType<typeof localState>>;
type Remote = { repo: Repo; data?: RemoteData; fetchedAt?: number; stale: boolean; attempted: number;
  checking: number; busy?: Promise<void>; again: boolean; deferred: boolean };
type Local = { repo: Repo; watch: RefWatch; data?: LocalData; busy?: Promise<void>; again: boolean };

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

export class Refresh {
  private remotes = new Map<string, Remote>();
  private locals = new Map<string, Local>();
  private notes?: NotesWatch;
  private sessions?: Sessions;
  private closed = false;
  private readonly root: string;
  private readonly github: GitHub;
  private readonly now: () => number;
  private readonly readLocal: typeof localState;
  constructor(root: string, github = liveGitHub(root), now = Date.now, readLocal = localState) {
    this.root = root; this.github = github; this.now = now; this.readLocal = readLocal;
  }

  async start(directory: string) {
    this.notes = new NotesWatch(join(directory, 'events', 'pr-flow'), key => { void this.refresh(key); });
    await this.notes.reconcile().catch(() => {});
    this.sessions = new Sessions(directory, cwd => { this.touched(cwd); }, this.now);
    await this.sessions.start();
  }

  private places(repos: Repo[]): Place[] {
    return repos.map(repo => ({ repo, path: join(this.root, repo.folder),
      worktrees: this.locals.get(repo.folder)?.data?.worktrees ?? [] }));
  }

  /** A session finished or waits in `cwd`: a push or pull request is likely. */
  touched(cwd: string) {
    const { repo: folder } = locate(cwd, this.places([...this.locals.values()].map(local => local.repo)));
    const entry = folder === undefined ? undefined : this.locals.get(folder);
    if (!entry) return;
    void this.refresh(slug(entry.repo));
    void this.local(entry.repo.folder);
  }

  async sessionList(repos: Repo[]) {
    return this.sessions?.list(this.places(repos)) ?? [];
  }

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
    for (const key of this.remotes.keys()) if (!keys.has(key)) this.remotes.delete(key);
    for (const repo of repos) {
      if (this.closed) return;
      const key = slug(repo);
      if (!this.remotes.has(key)) {
        this.remotes.set(key, { repo, stale: false, attempted: 0, checking: 0, again: false, deferred: false });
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
      const factor = fraction < .2 ? 2 : 1;
      if (remote.deferred || (fraction >= .05 && this.now() - remote.attempted >= BACKUP * factor)) {
        void this.refresh(key);
      } else if (remote.data?.pending.length) {
        if (this.now() - remote.checking >= CHECK * factor) void this.poll(key, remote);
      }
    }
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
        entry.attempted = this.now();
        try {
          const data = await this.github.snapshot(entry.repo, active);
          if (!active()) return;
          entry.data = data;
          entry.fetchedAt = this.now(); entry.stale = false; entry.checking = this.now();
        } catch {
          entry.stale = true;
          if (this.github.fraction(entry.repo.host) === 0) { entry.deferred = true; return; }
        }
      } while (entry.again && active());
    })();
    await entry.busy;
    entry.busy = undefined;
  }

  private async poll(key: string, entry: Remote) {
    entry.checking = this.now();
    let finished = false;
    const active = () => !this.closed && this.remotes.get(key) === entry;
    entry.busy = (async () => {
      try { finished = !await this.github.checks(entry.repo, entry.data!.pending, active); }
      catch { entry.stale = true; }
    })();
    await entry.busy;
    entry.busy = undefined;
    if (active() && (finished || entry.again)) void this.refresh(key);
  }

  async action<T>(repo: Repo, run: () => Promise<T>): Promise<T> {
    try { return await run(); }
    finally { void this.refresh(slug(repo)); void this.local(repo.folder); }
  }

  state(repos: Repo[]) {
    return { budgets: this.github.budgets([...new Set(repos.map(repo => repo.host))]), repos: repos.map(repo => {
      const remote = this.remotes.get(slug(repo));
      const local = this.locals.get(repo.folder)?.data;
      const data = remote?.data;
      const issues = data?.issues.map(issue => ({ ...issue, ...workState(issue, {
        prs: data.prs, branches: local?.branches ?? [], hasStatuses: data.hasStatuses,
      }) }));
      return { ...repo, ...local, runs: data?.runs, prs: data?.prs, issues,
        fetchedAt: remote?.fetchedAt, stale: remote?.stale ?? false };
    }) };
  }

  close() {
    this.closed = true; this.notes?.close(); this.sessions?.close();
    for (const local of this.locals.values()) local.watch.close();
    this.locals.clear(); this.remotes.clear();
  }
}
