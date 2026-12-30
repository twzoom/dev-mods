// The owner's Merge and Merge ready: a pull request is merged once it was tested on the newest default branch. Merge ready
// takes several, one at a time.
import { mergeStatus } from '../../plugins/gh-status/hooks/gh.ts';
import type { Pr } from '../../plugins/gh-status/types/index.d.ts';
import { isManual } from '../queue.ts';
import type { MergeResult, MergeRun, Repo } from '../types.ts';
import { Refused, say } from './git.ts';
import { slug, type GitHub } from './github.ts';
import { bringCurrent, contains, unmergeable, type Source } from './keep.ts';

const POLL = 30_000;
const LIMIT = 60 * 60_000;
/** What GitHub may still say about a branch that was just updated. */
const PASSING = ['behind base branch', 'required checks not finished', 'branch protection'];

export type MergeSource = Source & {
  github: Source['github'] & Pick<GitHub, 'fraction'> & {
    headRuns: (repo: Repo, head: string) => Promise<Omit<Awaited<ReturnType<GitHub['headRuns']>>, 'failures'>>;
  };
  /** Merges in its turn, unless `hold` then says why not: `held` is that reason. */
  merge: (repo: Repo, number: number, head: string, hold?: () => Promise<string | undefined>,
    via?: 'button' | 'merge-ready') => Promise<MergeResult & { held?: string }>;
  /** Whether a pull request's agent resolves a conflict by itself. Absent, every conflict stops the run. */
  resolves?: (repo: Repo, number: number) => boolean;
  /** Whether a branch update of this dashboard made the commit. */
  made: (repo: Repo, number: number, commit: string) => boolean;
};
/** A pull request as it was when the owner pressed. */
export type Queued = Pick<Pr, 'number' | 'head' | 'checks' | 'branch'>;
type Run = { repo: Repo; queue: Queued[]; step: string; stopping: boolean; wake: () => void; woken: Promise<void>; done?: Promise<void> };
/** What one look at a pull request found: it is dealt with, the run has to stop, or it has to wait. */
type Look = { next: true } | { stop: string } | { wait: string };

export class MergeReady {
  private runs = new Map<string, Run>();
  private presses = new Set<Promise<unknown>>();
  private closed = false;
  private readonly source: MergeSource;
  private readonly now: () => number;
  private readonly update: typeof bringCurrent;
  constructor(source: MergeSource, now = Date.now, update = bringCurrent) {
    this.source = { ...source, closed: () => this.closed || source.closed() };
    this.now = now;
    this.update = update;
  }

  start(repo: Repo, prs: Queued[]) {
    const key = slug(repo);
    if (this.closed) throw new Refused('The dashboard is closing');
    if (this.runs.has(key)) throw new Refused(`Merge ready is already running in ${repo.folder}`);
    const { promise: woken, resolve: wake } = Promise.withResolvers<void>();
    const run: Run = { repo, queue: [...prs].sort((a, b) => a.number - b.number), step: 'starting', stopping: false, wake, woken };
    this.runs.set(key, run);
    run.done = this.work(key, run).finally(() => { this.runs.delete(key); });
    return { message: `Merge ready started: ${run.queue.map(pr => `#${pr.number}`).join(', ')}` };
  }

  /** A merge under way still finishes. */
  stop(repo: Repo) {
    const run = this.runs.get(slug(repo));
    if (!run) throw new Refused(`Merge ready is not running in ${repo.folder}`);
    run.stopping = true;
    run.wake();
    return { message: 'Merge ready stops before the next merge' };
  }

  state(key: string): MergeRun | undefined {
    const run = this.runs.get(key);
    return run && { queue: run.queue.map(pr => pr.number), step: run.step, stopping: run.stopping };
  }

  /** The folders with a run. Nothing saves a run, so a restart would lose it. */
  running() { return [...this.runs.values()].map(run => run.repo.folder); }

  queued(key: string, number: number) { return this.runs.get(key)?.queue.some(pr => pr.number === number) ?? false; }

  /** The Merge button. `untested`: the owner confirmed to merge the commit as it is. */
  press(repo: Repo, number: number, head: string, untested = false): Promise<MergeResult> {
    if (this.closed) return Promise.reject(new Refused('The dashboard is closing'));
    const pressed = this.merge(repo, number, head, untested);
    const done: Promise<unknown> = pressed.catch(() => {}).finally(() => { this.presses.delete(done); });
    this.presses.add(done);
    return pressed;
  }

  private async merge(repo: Repo, number: number, head: string, untested: boolean): Promise<MergeResult> {
    const { source } = this;
    const merge = async (hold?: () => Promise<string | undefined>) => {
      const { held, ...result } = await source.merge(repo, number, head, hold, 'button');
      return { held, result };
    };
    if (untested) return (await merge()).result;
    const key = slug(repo);
    const changed = () => new Refused(`#${number} changed since it was checked. Check it and merge again.`);
    const unmerged = (message: string): MergeResult => ({ merged: false, message, untested: true });
    const context = source.context(key);
    if (!context) return unmerged(`#${number} was not checked against the default branch: its checkout was not read yet`);
    const pr = context.prs.find(item => item.number === number);
    if (!pr || pr.head !== head) throw changed();
    const { base } = context;
    // Only what lands on the default branch has to be tested with it.
    if (pr.base !== base) return (await merge()).result;

    // Only a failed check offers the untested merge: an error of the merge itself may come after GitHub merged.
    let unread: string | undefined;
    const { held, result } = await merge(async () => {
      if (this.closed) return 'closing';
      try { return await contains(source, context, pr) ? undefined : 'behind'; }
      catch (error) {
        unread = say((error as Error).message);
        return 'unread';
      }
    });
    if (!held) return result;
    if (held === 'closing') throw new Refused('The dashboard is closing');
    if (held === 'unread') return unmerged(`Could not check whether #${number} contains the newest ${base}: ${unread}`);

    const behind = `#${number} does not contain the newest ${base}`;
    let viewer: string;
    try { viewer = await source.github.viewer(repo); }
    catch (error) { return unmerged(`${behind}, and your GitHub account could not be read: ${say((error as Error).message)}`); }
    if (pr.fork || pr.author !== viewer) {
      return unmerged(`${behind}, and the dashboard updates only your own branches`);
    }
    const manual = isManual(pr.labels);
    // A run of its own has to merge it after the update, and a repository has one run at a time.
    if (manual && this.runs.has(key)) return unmerged(`${behind}, and Merge ready is running`);
    const outcome = await source.serial(key, () => this.update(source, context, pr, true));
    if (outcome.state === 'held' || outcome.state === 'failed') return unmerged(`The branch of #${number} was not updated: ${outcome.reason}`);
    // GitHub can't merge a conflict, tested or not.
    if (outcome.state === 'conflict') return { merged: false, message: `The branch of #${number} was not updated: it ${outcome.reason}` };
    if (outcome.state !== 'updated') throw changed();
    void source.refreshed(key);
    let next = 'Merge it once its checks have passed.';
    // The merge workflow skips a pull request with both labels, so `merge:manual` counts first.
    if (manual) {
      try {
        // As it was before the update: the run takes the new commit as an update, and knows that the old one had checks.
        this.start(repo, [pr]);
        next = 'Merge ready merges it once its checks have passed.';
      } catch (error) {
        next = `${(error as Error).message}, so merge it once its checks have passed.`;
      }
    } else if (pr.labels.some(label => label.toLowerCase() === 'merge:auto')) next = 'The merge workflow merges it once CI has passed.';
    return { merged: false, updated: true, message: `Updated #${number} with ${base}. ${next}` };
  }

  private async work(key: string, run: Run) {
    while (run.queue.length) {
      const seen = { ...run.queue[0] };
      const error = await this.finish(key, run, seen);
      if (run.stopping || this.closed) return;
      if (error) {
        await this.source.log(run.repo, { kind: 'stopped', via: 'merge-ready', branch: seen.branch, pr: seen.number, head: seen.head, error });
        return;
      }
      run.queue.shift();
    }
  }

  /** Merges one pull request, or says why the run has to stop. */
  private async finish(key: string, run: Run, seen: Queued): Promise<string | undefined> {
    const { github, sleep } = this.source;
    const pressed = { ...seen };
    const heads = new Set([pressed.head]);
    let spent = 0;
    while (!run.stopping && !this.closed) {
      let look: Look;
      try { look = await this.look(key, run, pressed, seen, heads); }
      catch (error) { look = { stop: say((error as Error).message) || 'that did not work' }; }
      const limited = github.pausedUntil(run.repo.host) !== undefined;
      if ('stop' in look && limited) look = { wait: 'waiting for the GitHub limit to reset' };
      if ('next' in look) return;
      if ('stop' in look) return look.stop;
      run.step = look.wait;
      if (spent >= LIMIT) return `not ready after 60 minutes: ${look.wait}`;
      const before = this.now();
      await Promise.race([sleep(github.fraction(run.repo.host) < .2 ? 2 * POLL : POLL), run.woken]);
      if (!limited) spent += this.now() - before;
    }
  }

  private async look(key: string, run: Run, pressed: Queued, seen: Queued, heads: Set<string | undefined>): Promise<Look> {
    const { source } = this;
    const { repo } = run;
    const { number } = pressed;
    if (!await source.refreshed(key)) return { wait: 'waiting for GitHub' };
    const context = source.context(key);
    if (!context) return { wait: 'waiting for the checkout' };
    const pr = context.prs.find(item => item.number === number);
    // Merged, closed or handed over to the merge workflow in the meantime.
    if (!pr || !isManual(pr.labels)) return { next: true };
    Object.assign(seen, { head: pr.head, branch: pr.branch });
    if (!heads.has(pr.head) && !source.made(repo, number, pr.head!)) return { stop: 'it changed after Merge ready was pressed' };
    heads.add(pr.head);

    const outcome = await source.serial(key, () => run.stopping
      ? Promise.resolve({ state: 'gone' as const, head: '', reason: undefined, wait: false }) : this.update(source, context, pr));
    if (outcome.state === 'gone') return { next: true };
    if (outcome.state === 'updated') {
      heads.add(outcome.head);
      return { wait: 'waiting for its checks on the newest ' + context.base };
    }
    // The agent's commit is new code, so the owner decides on it again: the others don't wait for that.
    if (outcome.state === 'conflict' && source.resolves?.(repo, number)) return { next: true };
    if (outcome.state !== 'current') return outcome.wait ? { wait: outcome.reason! } : { stop: outcome.reason! };
    // Updated by someone else before its turn: these are the checks of the old commit.
    if (source.replaced(repo, number, pr.head!)) return { wait: 'waiting for GitHub' };

    const status = mergeStatus(pr);
    const blocked = status.state === 'blocked' ? status.reasons.filter(reason => !PASSING.includes(reason)) : [];
    if (blocked.length) return { stop: blocked.join(', ') };
    const checking = { wait: 'waiting for its checks' };
    // Right after a push there may be no check yet: one that had checks has to pass them again.
    if (status.state !== 'ready' || (pressed.checks !== 'none' && pr.checks !== 'pass')) return checking;
    const runs = await source.github.headRuns(repo, pr.head!);
    if (runs.failed) return { stop: 'checks failing' };
    if (runs.unfinished) return checking;
    if (!runs.total && pr.head !== pressed.head && (await source.github.headRuns(repo, pressed.head!)).total) return checking;
    run.step = 'merging';
    // Its turn can come minutes later, after another merge or a slow push.
    const halted = () => run.stopping || source.closed() ? 'stopping' : undefined;
    const result = await source.merge(repo, number, pr.head!, async () => halted() ?? await unmergeable(source, context, pr) ?? halted());
    if (result.held) return { wait: result.held };
    return result.merged ? { next: true } : { stop: result.message };
  }

  async close() {
    this.closed = true;
    const runs = [...this.runs.values()];
    for (const run of runs) run.wake();
    await Promise.all([...this.presses, ...runs.map(run => run.done)]);
  }
}
