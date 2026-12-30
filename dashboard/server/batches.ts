// Starts the issues of a batch, each once the pull requests of the issues it waits for have merged.
import { randomUUID } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { fixOf, isFixing, isFor, issuePr } from '../ci.ts';
import { conflictFixOf, isConflicting, isResolving } from '../conflict.ts';
import { isManual } from '../queue.ts';
import { affected } from '../batch.ts';
import { pickForBatch } from '../auto.ts';
import { limitWait, startLimits, usageForStart } from '../startLimits.ts';
import type { Settings } from './settings.ts';
import type { UsageReader } from './usage.ts';
import type { Batch, BatchIssue, BatchIssueView, BatchPlan, BatchResolution, BatchView, LimitHold, Repo, RepoSnapshot, Session, SessionHost } from '../types.ts';
import { replaceFile } from './atomic.ts';
import { lanes, order, type Link, type Picked } from './batchOrder.ts';
import { readLinks } from './links.ts';
import { Refused } from './git.ts';
import { slug, type GitHub, type IssueLinks } from './github.ts';
import type { AgentRequests } from './starts.ts';

/** How long a new agent may take to show up anywhere. */
const SETTLE = 2 * 60_000;
const RETRY = 30_000;
const names = { claude: 'Claude', codex: 'Codex' } as const;
const HOSTS: SessionHost[] = ['claude', 'codex'];
const states = ['waiting', 'starting', 'started', 'failed', 'merged', 'closed'];
const reasons = ['link', 'part', 'files'];
/** What a pull request gets over without the owner. */
const PASSING = ['behind base branch', 'required checks not finished'];

/** Open issues, open pull requests and tracked files as GitHub has them now. */
export type BatchInput = { issues: Picked[]; prs: Set<number>; links: Map<number, IssueLinks>; tracked: string[] };
/** The sessions, and whether `claude agents` answered for them. */
export type Look = { sessions: Session[]; read: boolean };
export type BatchSource = {
  /** Waits for a new GitHub snapshot; nothing when there is none. */
  input: (repo: Repo) => Promise<BatchInput | undefined>;
  github: Pick<GitHub, 'linked' | 'isOpen' | 'outcome' | 'pausedUntil'>;
  /** Asks for the sessions again. */
  look: () => Promise<Look>;
  start: AgentRequests['start'];
  /** Whether an agent, also one the owner starts, is on its way for an issue and may not be listed yet. */
  startingOn: (folder: string, number: number) => boolean;
  /** Whether Claude agents may be running here, so that they have to be listed before anything starts. */
  claudeOn: () => boolean;
  /** Why this CLI can't start an agent now. */
  unavailable: (host: SessionHost) => string | undefined;
  settings: () => Promise<Pick<Settings, 'batch' | 'limits'>>;
  usage: Pick<UsageReader, 'current' | 'reading'>;
};

type Entry = {
  repo: Repo; batch?: Batch; error?: string; loading?: Promise<void>;
  /** Writes follow each other; nothing starts while the last one failed. */
  work: Promise<unknown>; unsaved: boolean;
  /** When this dashboard took the batch on. */
  boot: number; preparing: boolean; launching?: number; launch?: Promise<void>; retryAt: number;
  /** The snapshot for which an issue's outcome was asked, and when to ask again after a failure. */
  asked: Map<number, { fetchedAt: number; again?: number }>;
  views?: BatchIssueView[]; active: number; folders?: Set<string>;
};

const isCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;

/** Only a file this version wrote. Each issue comes after those it waits for, so there is no loop. */
function parse(text: string, key: string): Batch {
  const batch = JSON.parse(text);
  const before = new Set<number>();
  const valid = batch?.v === 1 && batch.repo === key && [batch.id, batch.folder].every(item => typeof item === 'string')
    && Object.hasOwn(names, batch.host) && (batch.auto === undefined || batch.auto === true) && isCount(batch.at) && [batch.stopped, batch.finished].every(at => at === undefined || isCount(at))
    && Array.isArray(batch.issues) && batch.issues.length > 0 && batch.issues.every((issue: BatchIssue) => {
      const good = isCount(issue?.number) && !before.has(issue.number) && typeof issue.title === 'string' && states.includes(issue.state)
        && [issue.at, issue.pr, issue.deferred].every(value => value === undefined || isCount(value))
        && (issue.error === undefined || typeof issue.error === 'string')
        && Array.isArray(issue.after) && issue.after.every(item => before.has(item?.number) && reasons.includes(item.why));
      before.add(issue?.number);
      return good;
    });
  if (!valid) throw Error('Unknown batch file');
  return batch;
}

const list = (numbers: number[]) => new Intl.ListFormat('en').format(numbers.map(number => `#${number}`));
const settled = (issues: BatchIssue[]) => issues.every(issue => issue.deferred || issue.state === 'merged' || issue.state === 'closed');
/** One with mockups to approve or another request waits for the owner, whatever it still runs. */
const requesting = ({ phase }: Session) => phase === 'mockups' || phase === 'blocked';
const workingAgent = (session: Session) => !requesting(session) && (session.state === 'started' || session.state === 'working'
  || ['plan-review', 'code-review', 'fixing-ci', 'fixing-conflict'].includes(session.phase ?? ''));
const askingAgent = (session: Session) => session.state === 'waiting' || requesting(session);

export class Batches {
  /** The page uses the thresholds from the same scan as the scheduler. */
  limits = startLimits();
  private readonly entries = new Map<string, Entry>();
  private closed = false;
  private readonly directory: string;
  private readonly source: BatchSource;
  private readonly now: () => number;
  constructor(directory: string, source: BatchSource, now = Date.now) {
    this.directory = join(directory, 'batches'); this.source = source; this.now = now;
  }

  private file(repo: Repo) {
    const parts = slug(repo).split('/');
    if (parts.length !== 3 || parts.some(part => !/^[\w.-]+$/.test(part) || /^\.+$/.test(part))) throw Error('Invalid repository name');
    return join(this.directory, parts[0], parts[1], parts[2] + '.json');
  }

  private async entry(repo: Repo): Promise<Entry> {
    const key = slug(repo);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { repo, work: Promise.resolve(), unsaved: false, boot: this.now(), preparing: false, retryAt: 0, asked: new Map(), active: 0 };
      this.entries.set(key, entry);
      entry.loading = this.load(entry);
    } else if (entry.error) entry.loading = this.load(entry);
    await entry.loading;
    return entry;
  }

  /** A file that can't be read stays as it is and starts nothing. It is tried again, as the owner may move it. */
  private async load(entry: Entry) {
    try {
      entry.batch = parse(await readFile(this.file(entry.repo), 'utf8'), slug(entry.repo));
      entry.error = undefined;
    } catch (error) {
      entry.error = (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined
        : `The batch file ~/.dev-mods/batches/${slug(entry.repo)}.json can't be read. Move it away to start a new batch`;
    }
  }

  /** Puts `next`, or the batch as it is by then, in place of the file as a whole. */
  private save(entry: Entry, next?: Batch): Promise<void> {
    const saved = entry.work.then(async () => {
      await replaceFile(this.file(entry.repo), JSON.stringify(next ?? entry.batch, null, 2) + '\n', rename);
      if (next) entry.batch = next;
      entry.unsaved = false;
    });
    entry.work = saved.catch(error => {
      // Every scan tries again, so only the first failure is told.
      if (!entry.unsaved) console.error('Dashboard batch:', (error as Error).message);
      // A new batch that was not written changes nothing.
      if (!next) entry.unsaved = true;
    });
    return saved;
  }

  /** Changes issues of the batch in memory and writes it, if it is still that batch. */
  private change(entry: Entry, id: string, number: number, change: Partial<BatchIssue>): Promise<void> {
    if (entry.batch?.id !== id) return Promise.resolve();
    entry.batch = { ...entry.batch, issues: entry.batch.issues.map(issue => issue.number === number ? { ...issue, ...change } : issue) };
    return this.save(entry);
  }

  /** The order of these issues, from GitHub as it is now. Refuses what can't run, and whatever can't be read. */
  private async order(repo: Repo, numbers: number[]) {
    const input = await this.source.input(repo);
    if (!input) throw new Refused('There is no new data from GitHub. Try again in a moment');
    const open = new Map(input.issues.map(issue => [issue.number, issue]));
    const picked = numbers.map(number => {
      const issue = open.get(number);
      if (!issue) throw new Refused(`#${number} is not an open issue`);
      return issue;
    });
    const links = new Map<number, Link[]>();
    const read = async (issue: Picked, parts: boolean) => {
      try {
        links.set(issue.number, await readLinks(this.source.github, repo, issue, input.links.get(issue.number),
          number => open.has(number) || input.prs.has(number), parts));
      } catch { throw new Refused(`Could not read what #${issue.number} waits for. Try again in a moment`); }
    };
    for (const issue of picked) await read(issue, true);
    // A part left out of the batch may say that it waits for its parent.
    for (const { why, number, repo: name } of [...links.values()].flat()) {
      const part = open.get(number);
      if (why === 'part' && !name && part && !links.has(number)) await read(part, false);
    }
    return order(picked, links, input.tracked, number => open.has(number));
  }

  async preview(repo: Repo, numbers: number[]): Promise<BatchPlan> {
    const { issues, warnings, add } = await this.order(repo, numbers);
    const lane = lanes(issues);
    const atOnce = (await this.source.settings().catch(() => undefined))?.batch?.atOnce;
    const active = [...this.entries.values()].reduce((sum, entry) => sum + entry.active, 0);
    return { issues: issues.map(issue => ({ ...issue, lane: lane.get(issue.number)! })), warnings, add,
      ...atOnce !== undefined && { atOnce, free: Math.max(0, atOnce - active) } };
  }

  /** With `auto`, `host` only settles near ties. */
  async start(repo: Repo, numbers: number[], host: SessionHost, auto?: true) {
    const entry = await this.entry(repo);
    const refuse = () => {
      if (this.closed) throw new Refused('The dashboard is closing');
      if (entry.error) throw new Refused(entry.error);
      if (entry.batch && !entry.batch.finished && !entry.batch.stopped) throw new Refused(`A batch is already running in ${repo.folder}. Stop it first`);
      if (entry.launching) throw new Refused(`#${entry.launching} is still being started. Try again in a moment`);
      const reason = this.off({ host, auto });
      if (reason) throw new Refused(reason);
    };
    refuse();
    if (entry.preparing) throw new Refused(`A batch is already being started in ${repo.folder}`);
    entry.preparing = true;
    try {
      const { issues } = await this.order(repo, numbers);
      refuse();
      const batch: Batch = { v: 1, id: randomUUID(), repo: slug(repo), folder: repo.folder, host, ...auto && { auto }, at: this.now(), issues };
      try { await this.save(entry, batch); }
      catch { throw new Refused('The batch could not be saved, so nothing starts'); }
      entry.boot = this.now();
      entry.retryAt = 0;
      entry.asked.clear();
      return { message: `Batch started with ${list(issues.map(issue => issue.number).sort((a, b) => a - b))}` };
    } finally { entry.preparing = false; }
  }

  /** Stop the whole batch or set aside one stopped job and its waiting dependents. Running agents go on. */
  async stop(repo: Repo, request?: BatchResolution) {
    const entry = await this.entry(repo);
    // A manual start may have happened since the preview, even while the GitHub snapshot was stale.
    const look = request && 'defer' in request ? await this.source.look() : undefined;
    const { batch } = entry;
    if (!batch || batch.stopped || batch.finished || entry.error) throw new Refused(`No batch is running in ${repo.folder}`);
    const defer = request && 'defer' in request ? request.defer : undefined;
    const numbers = affected(batch.issues, defer);
    if (request && (batch.id !== request.id || numbers.length !== request.affected.length
      || numbers.some((number, i) => number !== request.affected[i]))) throw new Refused('The batch changed. Check the affected issues again');
    if (defer !== undefined) {
      const issue = batch.issues.find(item => item.number === defer);
      const ask = entry.views?.find(item => item.number === defer)?.ask;
      if (!issue || issue.deferred || issue.pr || (entry.launching && numbers.includes(entry.launching))
        || !(issue.state === 'started' && ask?.kind === 'stopped' || issue.state === 'failed' && ask?.kind === 'failed')) {
        throw new Refused(`#${defer} is no longer a stopped batch job`);
      }
      if (!look || !this.listed(batch, look.read)) throw new Refused('Could not verify the running agents. Try again in a moment');
      const folders = new Set([...entry.folders ?? [], repo.folder, batch.folder]);
      const sessions = look.sessions.filter(s => s.repo && folders.has(s.repo));
      for (const number of numbers) {
        if ([...folders].some(folder => this.source.startingOn(folder, number))) {
          throw new Refused(`An agent for #${number} was just started. Check the batch again`);
        }
        if (this.agents(sessions, number).some(s => workingAgent(s) || askingAgent(s) || s.phase === 'pr-open')) {
          throw new Refused(`#${number} has an active agent. Check the batch again`);
        }
      }
      const deferred = this.now();
      const issues = batch.issues.map(item => numbers.includes(item.number) ? { ...item, deferred } : item);
      entry.batch = { ...batch, issues, ...settled(issues) && { finished: deferred } };
      try { await this.save(entry); }
      catch { throw new Refused('Deferral could not be saved. It may be lost after a restart'); }
      return { message: `Deferred ${list(numbers)} for this batch. Issues stay open` };
    }
    entry.batch = { ...batch, stopped: this.now() };
    try { await this.save(entry); }
    catch { throw new Refused('The batch stopped, but that could not be saved: it would go on after a restart'); }
    return { message: 'Batch stopped. Agents that run go on' };
  }

  /** Follows every batch, starts what is free to go and returns the repositories with their batches. */
  async scan(repos: RepoSnapshot[], look: Look): Promise<RepoSnapshot[]> {
    const settings = await this.source.settings().catch(() => undefined);
    if (settings) this.limits = startLimits(settings.limits);
    const atOnce = settings && { limit: settings.batch?.atOnce };
    const all = await Promise.all([...Map.groupBy(repos, slug).values()].map(async group => {
      const entry = await this.entry(group[0]);
      const repo = group.find(item => item.folder === entry.batch?.folder) ?? group[0];
      const folders = new Set(group.map(item => item.folder));
      entry.folders = folders;
      return { entry, repo, sessions: look.sessions.filter(session => session.repo !== undefined && folders.has(session.repo)) };
    }));
    for (const { entry, repo, sessions } of all) {
      if (entry.unsaved) await this.save(entry).catch(() => {});
      if (!repo.stale && repo.fetchedAt !== undefined) this.advance(entry, repo, sessions);
      this.judge(entry, repo, sessions, look.read);
    }
    for (const { entry, repo } of all) {
      this.launchNext(entry, repo, atOnce, all.reduce((sum, item) => sum + item.entry.active, 0), look.read);
    }
    const views = new Map(all.map(({ entry }) => [slug(entry.repo), this.view(entry)]));
    return repos.map(repo => ({ ...repo, ...views.get(slug(repo)) }));
  }

  private view({ batch, views, error }: Entry): { batch?: BatchView; batchError?: string } {
    if (error) return { batchError: error };
    if (!batch || !views) return {};
    const { v: _v, repo: _repo, issues: _issues, ...rest } = batch;
    return { batch: { ...rest, issues: views } };
  }

  /** Agents at work on an issue. A Codex session from elsewhere never reports its end, so it counts only during a turn. */
  private agents(sessions: Session[], number: number) {
    return sessions.filter(session => session.issue === number && (session.state !== 'ended' || session.phase === 'mockups') && session.phase !== 'done'
      && (!session.limited || session.state === 'started' || session.state === 'working'));
  }

  private pr(repo: RepoSnapshot, number: number) {
    return repo.prs?.find(pr => isFor(pr, { number, url: `https://${slug(repo)}/issues/${number}` }));
  }

  /** Takes over what happened since the last scan, whoever did it. */
  private advance(entry: Entry, repo: RepoSnapshot, sessions: Session[]) {
    const { batch } = entry;
    if (!batch || batch.finished) return;
    const set = (number: number, change: Partial<BatchIssue>) => { void this.change(entry, batch.id, number, change).catch(() => {}); };
    for (const issue of batch.issues) {
      const { number, state } = issue;
      if (issue.deferred || state === 'merged' || entry.launching === number || (batch.stopped && state !== 'started' && state !== 'starting')) continue;
      const isOpen = repo.issues?.some(item => item.number === number) ?? false;
      const pr = this.pr(repo, number);
      if (isOpen && (pr || this.agents(sessions, number).length)) {
        if (state !== 'started') set(number, { state: 'started', at: this.now(), pr: pr?.number, error: undefined });
        else if (pr && pr.number !== issue.pr) set(number, { pr: pr.number });
      } else if (isOpen && state === 'closed') {
        set(number, { state: 'failed', at: this.now(), error: 'was closed and opened again' });
      }
      if (!isOpen || (issue.pr && !pr && !repo.prs?.some(item => item.number === issue.pr))) this.ask(entry, batch.id, repo, issue, isOpen);
    }
    if (settled(entry.batch!.issues)) {
      entry.batch = { ...entry.batch!, finished: this.now() };
      void this.save(entry).catch(() => {});
    }
  }

  /** Asks GitHub once per snapshot how an issue or its pull request ended. */
  private ask(entry: Entry, id: string, repo: RepoSnapshot, { number, pr }: BatchIssue, isOpen: boolean) {
    const last = entry.asked.get(number);
    const fetchedAt = repo.fetchedAt!;
    if (!repo.defaultBranch || this.source.github.pausedUntil(repo.host)
      || (last && last.fetchedAt === fetchedAt && this.now() < (last.again ?? Infinity))) return;
    entry.asked.set(number, { fetchedAt });
    this.source.github.outcome(repo, number, repo.defaultBranch, pr).then(async outcome => {
      const issue = entry.batch?.id === id ? entry.batch.issues.find(item => item.number === number) : undefined;
      if (this.closed || !issue || issue.deferred || issue.state === 'merged') return;
      if (outcome === 'merged') await this.change(entry, id, number, { state: 'merged', at: this.now(), error: undefined });
      else if (outcome === 'closed' && !isOpen && issue.state !== 'closed') {
        await this.change(entry, id, number, { state: 'closed', at: this.now(), error: undefined });
      } else if (outcome === 'open' && isOpen && issue.pr === pr) await this.change(entry, id, number, { pr: undefined });
    }).catch(() => { entry.asked.set(number, { fetchedAt, again: this.now() + RETRY }); });
  }

  /** Says where each issue stands, and counts the agents that work without a pull request yet. */
  private judge(entry: Entry, repo: RepoSnapshot, sessions: Session[], read: boolean) {
    const { batch } = entry;
    if (!batch) return;
    const lane = lanes(batch.issues);
    entry.active = 0;
    entry.views = batch.issues.map(issue => {
      const { active, ...verdict } = this.verdict(entry, batch, repo, issue, sessions, read);
      if (active || entry.launching === issue.number) entry.active++;
      if (batch.stopped || batch.finished) delete verdict.ask;
      const current = entry.batch!.issues.find(item => item.number === issue.number)!;
      return { ...current, lane: lane.get(issue.number)!, ...verdict };
    });
  }

  private verdict(entry: Entry, batch: Batch, repo: RepoSnapshot, issue: BatchIssue, sessions: Session[], read: boolean):
    Pick<BatchIssueView, 'status' | 'reason' | 'ask'> & { active?: boolean } {
    const at = issue.at ?? batch.at;
    const running = (reason: string, active = false) => ({ status: 'running' as const, reason, active });
    const asks = (kind: NonNullable<BatchIssueView['ask']>['kind'], reason: string, since = at, elsewhere = false, active = false) =>
      ({ status: 'asks' as const, reason, ask: { kind, since, elsewhere }, active });
    if (issue.deferred) return { status: 'done', reason: 'deferred' };
    if (issue.state === 'merged') return { status: 'done', reason: 'merged' };
    if (issue.state === 'closed') return asks('closed', 'was closed without a merged pull request');
    if (issue.state === 'failed') return asks('failed', issue.error ?? 'did not start');
    if (issue.state === 'waiting') {
      const left = issue.after.map(item => item.number).filter(number => batch.issues.find(item => item.number === number)!.state !== 'merged');
      return { status: 'waiting', reason: batch.stopped ? 'was not started' : left.length ? `waits for ${list(left)}` : 'starts next' };
    }
    if (entry.launching === issue.number) return running('is being started');

    const agents = this.agents(sessions, issue.number);
    const working = agents.find(workingAgent);
    if (working) return running(`${names[working.host]} is working`, issue.pr === undefined);
    const asking = agents.find(askingAgent);
    if (asking) {
      return asks('agent', asking.phase === 'mockups' ? 'has mockups to approve' : asking.phase === 'blocked' ? `${names[asking.host]} needs you to go on` : `${names[asking.host]} asks you something`,
        asking.at, true, issue.pr === undefined);
    }
    if (!repo.issues?.some(item => item.number === issue.number)
      || (issue.pr !== undefined && !repo.prs?.some(pr => pr.number === issue.pr))) return running('waits for GitHub to say how it ended');
    const pr = repo.prs?.find(item => item.number === issue.pr);
    if (pr) {
      const { state, reasons } = pr.merge;
      const since = Date.parse(pr.updatedAt ?? '') || at;
      const conflicts = isConflicting(repo, pr);
      if (conflicts && isResolving(conflictFixOf(repo, pr))) return running(`PR #${pr.number} conflicts with ${pr.base} and its agent resolves it`);
      if (state === 'ready' && isManual(pr.labels)) return asks('pr', `PR #${pr.number} is ready to merge`, since, true);
      if (state !== 'blocked' || reasons.every(reason => PASSING.includes(reason))) {
        return running(`PR #${pr.number} ${reasons.length ? `waits: ${reasons.join(', ')}` : 'is about to merge'}`);
      }
      const onlyCi = pr.checks === 'fail' && reasons.every(reason => reason === 'checks failing' || PASSING.includes(reason));
      if (onlyCi && isFixing(fixOf(repo, pr))) return running(`PR #${pr.number} failed CI and is being fixed automatically`);
      // The Inbox already has a row for a conflict, and for a failing pull request of a single issue.
      return asks('pr', `PR #${pr.number} is blocked: ${reasons.join(', ')}`, since, conflicts || onlyCi && issuePr(repo, pr) !== undefined);
    }
    const last = Math.max(at, ...sessions.filter(session => session.issue === issue.number).map(session => session.at));
    if (this.now() - Math.max(at, entry.boot) < SETTLE) return running('was just started', true);
    if (repo.stale || (repo.fetchedAt ?? 0) < last || !this.listed(batch, read)) return running('is being checked');
    if (issue.state === 'starting') {
      const error = 'may not have started, as the dashboard closed. Look at the Agents tab, then start it again';
      void this.change(entry, batch.id, issue.number, { state: 'failed', at: this.now(), error }).catch(() => {});
      return asks('failed', error, this.now());
    }
    return asks('stopped', 'its agent stopped without a pull request', last, agents.some(session => session.resume || session.phase === 'stalled'));
  }

  /** Whether the Claude agents are known. Any of them may already work on an issue, also on one of a Codex batch. */
  private listed(batch: Batch, read: boolean) { return read || ((batch.auto || batch.host !== 'claude') && !this.source.claudeOn()); }

  /** Why nothing may start in this repository now. */
  private held(entry: Entry, batch: Batch, repo: RepoSnapshot, atOnce: { limit?: number } | undefined, active: number) {
    if (entry.unsaved) return 'waits, as the batch could not be saved';
    if (repo.stale || repo.fetchedAt === undefined) return 'waits for new data from GitHub';
    if (this.source.github.pausedUntil(repo.host)) return 'waits for the GitHub limit to reset';
    if (!atOnce) return 'waits, as settings.json is not valid';
    if (atOnce.limit !== undefined && active >= atOnce.limit) return `waits for a free place, with ${atOnce.limit} at once`;
    return this.off(batch);
  }

  /** Why no CLI of this batch can start an agent now. Auto needs only one of them. */
  private off({ host, auto }: Pick<Batch, 'host' | 'auto'>) {
    if (!auto) return this.source.unavailable(host);
    const reasons = HOSTS.map(item => this.source.unavailable(item));
    return reasons.every(reason => reason !== undefined) ? reasons[HOSTS.indexOf(host)] : undefined;
  }

  /** The CLI for the next start of this batch, and why it has to wait. */
  private next(batch: Batch): { host: SessionHost; wait?: ReturnType<Batches['usageWait']> } {
    const { host: preferred, auto } = batch;
    if (!auto) return { host: preferred, wait: this.usageWait(preferred) };
    const hosts = HOSTS.filter(item => !this.source.unavailable(item));
    // A pick needs the first reading of every CLI.
    for (const host of hosts) {
      const wait = this.usageWait(host);
      if (wait && !wait.hold) return { host, wait };
    }
    const host = pickForBatch({ limits: this.source.usage.current(), hosts, preferred, now: this.now() }, this.limits)?.host;
    return host ? { host, wait: this.usageWait(host) } : { host: preferred, wait: { reason: this.off(batch) ?? 'starts next' } };
  }

  /** Why no agent should start on this tool now, going by its usage. */
  usageWait(host: SessionHost): { hold?: LimitHold; reason: string } | undefined {
    const { usage } = this.source;
    const tool = usage.current().find(item => item.id === host);
    const { hold, reading } = usageForStart(tool, this.limits, this.now(), usage.reading(host));
    if (hold) return { hold, reason: limitWait(hold) };
    if (reading) return { reason: `Reading ${names[host]} limits` };
  }

  private launchNext(entry: Entry, repo: RepoSnapshot, atOnce: { limit?: number } | undefined, active: number, read: boolean) {
    const { batch } = entry;
    if (!batch || batch.stopped || batch.finished || entry.error || this.closed) return;
    const state = new Map(batch.issues.map(issue => [issue.number, issue.state]));
    const due = batch.issues.filter(issue => !issue.deferred && issue.state === 'waiting' && issue.after.every(item => state.get(item.number) === 'merged')
      && repo.issues?.some(item => item.number === issue.number)).map(issue => issue.number).sort((a, b) => a - b);
    if (!due.length) return;
    const held = this.held(entry, batch, repo, atOnce, active);
    const { host: holder, wait } = held ? { host: batch.host } : this.next(batch);
    if (wait) {
      entry.views = entry.views?.map(view => due.includes(view.number) ? { ...view, ...wait, ...wait.hold && { holder } } : view);
      return;
    }
    // A launch asks for the list again, so an old answer holds nothing back.
    const reason = held ?? (this.listed(batch, read) ? undefined : 'waits for the list of Claude agents');
    if (reason) entry.views = entry.views?.map(view => due.includes(view.number) ? { ...view, reason } : view);
    if (held || entry.launching || this.now() < entry.retryAt) return;
    const number = due[0];
    entry.launching = number;
    entry.active++;
    entry.launch = this.launch(entry, batch, repo, number)
      .catch(error => { entry.retryAt = this.now() + RETRY; console.error('Dashboard batch:', (error as Error).message); })
      .finally(() => { entry.launching = undefined; });
  }

  /** Writes down that it starts an issue before it does: after a crash that start is never repeated. */
  private async launch(entry: Entry, batch: Batch, repo: RepoSnapshot, number: number) {
    const look = await this.source.look();
    const folder = new Set([repo.folder, batch.folder]);
    if (!this.listed(batch, look.read)) { entry.retryAt = this.now() + RETRY; return; }
    if (this.agents(look.sessions.filter(session => session.repo !== undefined && folder.has(session.repo)), number).length) return;
    const allowed = () => !this.closed && entry.batch?.id === batch.id && !entry.batch.stopped && !entry.batch.finished
      && !entry.batch.issues.find(issue => issue.number === number)?.deferred;
    if (!allowed() || this.next(batch).wait) return;
    const waiting = { state: 'waiting' as const, at: undefined };
    try { await this.change(entry, batch.id, number, { state: 'starting', at: this.now(), error: undefined }); }
    catch { await this.change(entry, batch.id, number, waiting).catch(() => {}); return; }
    const { host, wait } = this.next(batch);
    if (!allowed() || wait) { await this.change(entry, batch.id, number, waiting); return; }
    const issue = repo.issues!.find(item => item.number === number)!;
    const reply = await this.source.start({ repo, issue, action: issue.inWork ? 'resume' : 'work', host })
      .catch(error => ({ status: 500, body: { message: (error as Error).message } }));
    if (reply.status === 200) await this.change(entry, batch.id, number, { state: 'started', at: this.now() });
    // A start that gave no answer may still happen, so it is never repeated.
    else if (!reply.body.maybe && this.source.github.pausedUntil(repo.host)) await this.change(entry, batch.id, number, waiting);
    else {
      await this.change(entry, batch.id, number, { state: 'failed', at: this.now(),
        error: reply.body.message.replace(new RegExp(`^#${number} `), '') });
    }
  }

  /** A start under way still finishes, so its result is saved. */
  async close() {
    this.closed = true;
    await Promise.all([...this.entries.values()].map(async entry => { await entry.launch; await entry.work; }));
  }
}
