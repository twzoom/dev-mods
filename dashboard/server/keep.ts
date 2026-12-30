// Keeps the owner's open pull requests up to date with the default branch by merging it in, never under a working agent.
import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isIssueBranch } from '../../plugins/gh-status/hooks/gh.ts';
import type { Pr } from '../../plugins/gh-status/types/index.d.ts';
import type { ActivityLine, Keeping, Repo } from '../types.ts';
import { real, within, worktrees } from './cleanup.ts';
import { localGit, merge } from './conflicts.ts';
import { remoteHeads } from './flights.ts';
import { git, say } from './git.ts';
import type { GitHub } from './github.ts';
import type { Presence } from './sessions.ts';

const RETRY = 10 * 60_000;
const LOOK = 60_000;
const PUSH = 5 * 60_000;

/** A repository on GitHub with every checkout of it here. */
export type KeepContext = {
  repo: Repo; base: string; prs: Pr[];
  checkouts: { folder: string; path: string; worktrees: { branch?: string; revision?: string }[] }[];
  /** The last branch check: the default branch's commit and the branches that conflict with it. */
  scan?: { main: string; conflicts: Set<string> };
};
export type Source = {
  context: (key: string) => KeepContext | undefined;
  /** Where the agents work, from a new read of `claude agents` or as of the last scan. */
  sessions: (fresh: boolean) => Promise<Presence>;
  /** One write at a time on a repository. */
  serial: <T>(key: string, run: () => Promise<T>) => Promise<T>;
  /** Reads GitHub again, starting after this call; false when that failed. */
  refreshed: (key: string) => Promise<boolean>;
  log: (repo: Repo, line: Omit<ActivityLine, 'v' | 'at'>) => Promise<void>;
  /** Why a branch was not updated, logged once per commit and reason. */
  held: (repo: Repo, line: Pick<ActivityLine, 'branch' | 'pr' | 'head' | 'error'>) => Promise<void>;
  /** Whether an update since `after` moved a pull request on from this commit, so GitHub has to be read again first. */
  replaced: (repo: Repo, number: number, head: string, after: number) => boolean;
  github: Pick<GitHub, 'viewer' | 'pull' | 'updateBranch' | 'assertAvailable' | 'pausedUntil'>;
  closed: () => boolean;
  sleep: (ms: number) => Promise<unknown>;
};
/** `wait`: what holds it ends by itself. `gone`: no longer an open pull request into the default branch. */
export type Outcome = { state: 'current' | 'updated' | 'held' | 'conflict' | 'failed' | 'gone'; head: string; reason?: string; wait?: boolean };

async function read(path: string, args: string[]) {
  const result = await git(path, args);
  if (result.code || result.truncated) throw Error(say(result.stderr) || `git ${args[0]} failed`);
  return result.stdout.trim();
}

const ancestor = async (path: string, older: string, newer: string) =>
  (await git(path, ['merge-base', '--is-ancestor', older, newer])).code === 0;

/** The branch a worktree left its HEAD for: Git lists it as detached during a rebase or bisect. */
async function paused(folder: string) {
  const files = await git(folder, ['rev-parse', '--path-format=absolute', '--git-path', 'rebase-merge/head-name',
    '--git-path', 'rebase-apply/head-name', '--git-path', 'BISECT_START']);
  for (const file of files.code ? [] : files.stdout.split(/\r?\n/).filter(Boolean)) {
    try { return (await readFile(file, 'utf8')).trim().replace(/^refs\/heads\//, ''); } catch { /* Not under way. */ }
  }
}

/** The checkout to run git in, and the worktree that has the branch. */
async function find(context: KeepContext, branch: string): Promise<{ path: string; tree?: string; detached?: boolean }> {
  for (const { path } of context.checkouts) for (const tree of await worktrees(path)) {
    if (tree.branch === branch) return { path, tree: tree.folder };
    if (!tree.branch && await paused(tree.folder) === branch) return { path, tree: tree.folder, detached: true };
  }
  return { path: context.checkouts[0].path };
}

/** An agent on the branch, its issue or its worktree, or one in a main checkout that could be on any issue. */
const agentOn = (context: KeepContext, pr: Pr, presence: Presence, tree?: string) => presence.places.some(place => {
  if (!place.working) return false;
  if (tree && place.cwds.some(cwd => within(tree, cwd))) return true;
  if (!context.checkouts.some(checkout => checkout.folder === place.repo)) return false;
  if (place.issue === undefined) return place.worktree === undefined;
  return isIssueBranch(pr.branch, place.issue) || pr.closes.some(url => url.endsWith(`/issues/${place.issue}`));
});

async function uncommitted(tree: string) {
  if (await read(tree, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'])) return true;
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    if (!(await git(tree, ['rev-parse', '--quiet', '--verify', name])).code) return true;
  }
  return false;
}

/** A file only this worktree has, where the new commit brings its own. `git status` doesn't list ignored ones. */
async function inTheWay(tree: string, from: string, to: string) {
  const added = (await read(tree, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=A', from, to])).split('\0').filter(Boolean);
  const present: string[] = [];
  for (const file of added) if (await lstat(join(tree, file)).catch(() => undefined)) present.push(file);
  for (let start = 0; start < present.length; start += 50) {
    const [found] = (await read(tree, ['ls-files', '--others', '-z', '--', ...present.slice(start, start + 50)])).split('\0');
    if (found) return found;
  }
}

/** Moves a worktree on. Killing a slow checkout would leave it half written, and by default Git overwrites ignored files. */
const forward = (tree: string, commit: string) => git(tree, ['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', commit], PUSH);

async function attempt(source: Source, context: KeepContext, pr: Pr): Promise<Outcome> {
  const { github } = source;
  const { repo, base } = context;
  const branch = pr.branch, head = pr.head ?? '';
  const held = (reason: string, wait = false): Outcome => ({ state: 'held', head, reason, wait });
  // No caller may push to someone else's branch.
  if (pr.author !== await github.viewer(repo)) return { state: 'gone', head };
  const { path, tree, detached } = await find(context, branch);
  const where = tree && (relative(real(path), real(tree)).replaceAll('\\', '/') || context.checkouts.find(item => item.path === path)!.folder);
  if (tree && !existsSync(tree)) return held(`its worktree ${where} is missing`);
  if (detached) return held(`a rebase or bisect is under way in ${where}`);
  async function unready(fresh: boolean): Promise<Outcome | undefined> {
    const presence = await source.sessions(fresh);
    if (!presence.fresh) return held('the agent sessions could not be read', true);
    if (agentOn(context, pr, presence, tree)) return held('its agent is working', true);
    if (tree && await uncommitted(tree)) return held(`uncommitted changes in ${where}`);
  }
  const before = await unready(false);
  if (before) return before;
  // Every local copy of the branch, checked out or not, has to be part of what GitHub has.
  let local: string | undefined;
  for (const checkout of context.checkouts) {
    const copy = (await git(checkout.path, ['rev-parse', '--quiet', '--verify', `refs/heads/${branch}`])).stdout.trim();
    if (copy && copy !== head && !await ancestor(checkout.path, copy, head)) return held('has commits that are not pushed');
    if (tree && checkout.path === path) local = copy;
  }

  const now = await github.pull(repo, pr.number);
  if (!now.open || now.fork || now.base !== base) return { state: 'gone', head };
  const moved = held('it was just pushed to', true);
  if (now.head !== head) return moved;
  const run = localGit(path);
  const remote = await remoteHeads(run, [], new Set(), () => github.assertAvailable(repo.host), [base, branch]);
  const main = remote.get(base);
  if (!main) throw Error(`origin has no ${base}`);
  if (remote.get(branch) !== head) return moved;

  const contains = await ancestor(path, main, head);
  const behind = local !== undefined && local !== head;
  if (contains && !behind) return { state: 'current', head };
  let commit = head;
  if (!contains) {
    const trial = await merge(run, head, main);
    if (trial.files.length) return { state: 'conflict', head, reason: `conflicts with ${base} in ${trial.files.join(', ')}` };
    if (tree) {
      // commit-tree doesn't read commit.gpgsign. No ref and no file moves yet.
      const sign = (await git(tree, ['config', '--type=bool', 'commit.gpgsign'])).stdout.trim() === 'true';
      commit = await read(tree, ['commit-tree', ...sign ? ['-S'] : [], '-p', head, '-p', main,
        '-m', `Merge branch '${base}' into ${branch}`, trial.tree]);
    }
  }

  // The last look before anything moves: an agent may have started since.
  const late = await unready(true);
  if (late) return late;
  const inPlace = async () => await read(tree!, ['rev-parse', 'HEAD']) === local
    && (await git(tree!, ['symbolic-ref', '--quiet', 'HEAD'])).stdout.trim() === `refs/heads/${branch}`;
  if (tree && !await inPlace()) return moved;
  const obstacle = tree && await inTheWay(tree, local!, commit);
  if (obstacle) return held(`${obstacle} in ${where} is not in Git and would be overwritten`);
  if (source.closed()) return held('the dashboard is closing');

  if (contains) {
    const caught = await forward(tree!, head);
    if (caught.code) throw Error(say(caught.stderr) || 'git merge failed');
    return { state: 'current', head };
  }
  if (!tree) {
    await github.updateBranch(repo, pr.number, head);
    // GitHub answers before it has made the commit, and may never make it.
    let made: string | undefined;
    for (let tries = 0; !made && tries < 10 && !source.closed(); tries++) {
      await source.sleep(3000);
      const next = (await github.pull(repo, pr.number)).head;
      if (next !== head) made = next;
    }
    if (!made) throw Error('GitHub has not updated the branch yet');
    // Someone may have pushed on top since: only a merge into the old head is this update.
    await remoteHeads(run, [], new Set(), () => github.assertAvailable(repo.host), [branch]);
    const parents = (await git(path, ['show', '-s', '--format=%P', made])).stdout.trim().split(' ');
    if (parents.length !== 2 || parents[0] !== head) made = undefined;
    await source.log(repo, { kind: 'update', via: 'github', branch, pr: pr.number, head, commit: made });
    return { state: 'updated', head: made ?? head };
  }
  // The commit descends from head, so this can't drop one. A plain push would bring back a branch deleted since.
  const pushed = await git(tree, ['push', '--no-follow-tags', '--recurse-submodules=no',
    `--force-with-lease=refs/heads/${branch}:${head}`, 'origin', `${commit}:refs/heads/${branch}`], PUSH);
  if (pushed.code) throw Error(say(pushed.stderr) || 'git push failed');
  // A push hook can take minutes, so look again. A worktree left behind is caught up on a later pass.
  async function follow() {
    const woken = await unready(true);
    if (woken) return woken.reason;
    if (!await inPlace()) return 'it moved during the push';
    const moving = await forward(tree!, commit);
    if (moving.code) return say(moving.stderr) || 'git merge failed';
  }
  const error = await follow().catch(problem => say((problem as Error).message) || 'git failed');
  await source.log(repo, { kind: 'update', via: 'worktree', branch, pr: pr.number, head, commit,
    ...error && { error: `${where} was not moved: ${error}` } });
  return { state: 'updated', head: commit };
}

/** Whether the pull request's commit contains the default branch, from a new read of it. */
export async function contains(source: Source, context: KeepContext, pr: Pr) {
  const { path } = context.checkouts[0];
  // Passing the pull request fetches its commit, from a fork too.
  const remote = await remoteHeads(localGit(path), [pr], new Set(), () => source.github.assertAvailable(context.repo.host), [context.base]);
  const main = remote.get(context.base);
  if (!main) throw Error(`origin has no ${context.base}`);
  return ancestor(path, main, pr.head!);
}

/**
 * Merges the newest default branch into one pull request's branch, if it is safe to, and logs why it did not.
 * `behind`: whether the branch lacks the default branch, by default as of the last scan.
 */
export async function bringCurrent(source: Source, context: KeepContext, pr: Pr, behind?: boolean): Promise<Outcome> {
  let outcome: Outcome;
  try { outcome = await attempt(source, context, pr); }
  catch (error) {
    const reason = say((error as Error).message) || 'the update failed';
    outcome = source.github.pausedUntil(context.repo.host) ? { state: 'held', head: pr.head ?? '', reason, wait: true }
      : { state: 'failed', head: pr.head ?? '', reason };
  }
  if ((outcome.state === 'failed' || outcome.state === 'held') && !source.closed()) {
    const main = context.scan?.main;
    // A current branch that only its worktree has to catch up with is no held update.
    if (outcome.state === 'failed' || (behind ?? !(main && await ancestor(context.checkouts[0].path, main, pr.head!)))) {
      await source.held(context.repo, { branch: pr.branch, pr: pr.number, head: pr.head,
        error: outcome.state === 'failed' ? `the update failed: ${outcome.reason}` : outcome.reason });
    }
  }
  return outcome;
}

/** Why a pull request can't be merged this moment, from new reads: it was current and idle a while ago. */
export async function unmergeable(source: Source, context: KeepContext, pr: Pr): Promise<string | undefined> {
  const { path, tree } = await find(context, pr.branch);
  const presence = await source.sessions(true);
  if (!presence.fresh) return 'the agent sessions could not be read';
  if (agentOn(context, pr, presence, tree)) return 'its agent is working';
  // Last, as GitHub can't merge on the condition that the default branch did not move.
  const remote = await remoteHeads(localGit(path), [], new Set(), () => source.github.assertAvailable(context.repo.host),
    [context.base, pr.branch]);
  const main = remote.get(context.base);
  if (!main || remote.get(pr.branch) !== pr.head || !await ancestor(path, main, pr.head!)) return `waiting for the newest ${context.base}`;
}

type Held = { branch: string; pr: number; reason: string };
type Entry = { held: Held[]; failed: Map<number, { tip: string; at: number; reason: string }>; updating?: string;
  running?: Promise<void>; again: boolean; looked: number; agents: string };

const working = (presence: Presence) => JSON.stringify(presence.places.filter(place => place.working)
  .map(place => [place.repo, place.issue, place.cwds]));

export class Keeper {
  private entries = new Map<string, Entry>();
  private closing = false;
  private readonly source: Source;
  private readonly now: () => number;
  /** Pull requests a Merge ready run takes care of. */
  private readonly queued: (key: string, number: number) => boolean;
  constructor(source: Source, queued: (key: string, number: number) => boolean = () => false, now = Date.now) {
    this.source = { ...source, closed: () => this.closing || source.closed() };
    this.queued = queued; this.now = now;
  }

  /** The branches were just checked. */
  scanned(key: string): Promise<void> {
    if (this.closing) return Promise.resolve();
    let entry = this.entries.get(key);
    if (!entry) this.entries.set(key, entry = { held: [], failed: new Map(), again: false, looked: 0, agents: '' });
    if (entry.running) { entry.again = true; return entry.running; }
    entry.running = (async () => {
      do {
        entry.again = false;
        try { await this.pass(key, entry); }
        catch (error) { console.error('Dashboard updates of branches:', (error as Error).message); }
      } while (entry.again && !this.closing);
    })().finally(() => { entry.running = undefined; });
    return entry.running;
  }

  /** On every scan: held branches get another look once a minute, or as soon as the agents change. */
  async look(key: string) {
    const entry = this.entries.get(key);
    if (!entry?.held.length || entry.running) return;
    if (this.now() - entry.looked >= LOOK || working(await this.source.sessions(false)) !== entry.agents) void this.scanned(key);
  }

  private async pass(key: string, entry: Entry) {
    const context = this.source.context(key);
    if (!context?.scan) return;
    const { main, conflicts } = context.scan;
    entry.looked = this.now();
    entry.agents = working(await this.source.sessions(false));
    const held: Held[] = [];
    let updated = false;
    const prs = context.prs.filter(pr => pr.head && !pr.fork && pr.base === context.base && pr.branch !== context.base
      && !conflicts.has(pr.branch)).sort((a, b) => a.number - b.number);
    const viewer = prs.length ? await this.source.github.viewer(context.repo) : '';
    for (const pr of prs) {
      if (this.closing) return;
      if (pr.author !== viewer || this.queued(key, pr.number)) continue;
      const hold = (reason: string) => { held.push({ branch: pr.branch, pr: pr.number, reason }); };
      const { path } = context.checkouts[0];
      const contains = await ancestor(path, main, pr.head!);
      const copy = context.checkouts.flatMap(checkout => checkout.worktrees).find(tree => tree.branch === `refs/heads/${pr.branch}`)?.revision;
      if (contains && (!copy || copy === pr.head || !await ancestor(path, copy, pr.head!))) continue;
      const tip = `${pr.head}:${main}:${copy}`;
      const failed = entry.failed.get(pr.number);
      if (failed?.tip === tip && this.now() - failed.at < RETRY) { hold(failed.reason); continue; }
      entry.failed.delete(pr.number);
      entry.updating = pr.branch;
      let outcome: Outcome;
      try {
        outcome = await this.source.serial(key, async () => this.source.replaced(context.repo, pr.number, pr.head!, this.now() - RETRY)
          ? { state: 'current', head: pr.head! } : await bringCurrent(this.source, context, pr, !contains));
      }
      finally { entry.updating = undefined; }
      if (outcome.state === 'updated') updated = true;
      else if (outcome.state === 'failed') {
        const reason = `the update failed: ${outcome.reason}`;
        entry.failed.set(pr.number, { tip, at: this.now(), reason });
        hold(reason);
      } else if (outcome.state === 'held' && !contains) hold(outcome.reason!);
    }
    entry.held = held;
    if (updated) void this.source.refreshed(key);
  }

  state(key: string): Omit<Keeping, 'pull'> {
    const entry = this.entries.get(key);
    return { updating: entry?.updating, held: entry?.held ?? [] };
  }

  /** Stops before the next push and lets a git command under way finish. */
  async close() {
    this.closing = true;
    await Promise.all([...this.entries.values()].map(entry => entry.running));
  }
}
