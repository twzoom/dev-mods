/** Resumes an issue's agent when CI fails on its pull request. It only decides when to start: the agent does the fixing. */
import { FIX_WINDOW, issuePr } from '../ci.ts';
import { ciSettings, type Settings } from './settings.ts';
import { slug, type GitHub } from './github.ts';
import type { Presence } from './sessions.ts';
import type { AgentRequests } from './starts.ts';
import type { CiFix, CiStart, MergePr, Repo, RepoSnapshot, Session, SessionHost, WorkIssue } from '../types.ts';

/** A pull request with this label is the owner's to fix, a conflict included. */
export const SKIP_LABEL = 'ci:manual';
export const skipped = (labels: string[]) => labels.some(label => label.toLowerCase() === SKIP_LABEL);
/** The longest context the dashboard's start takes. */
const CONTEXT = 300;

type HeadRuns = Awaited<ReturnType<GitHub['headRuns']>>;
type Failure = HeadRuns['failures'][number];
type Head = { head: string; fetchedAt?: number; runs?: HeadRuns; current: boolean };

type Options = {
  refresh: {
    ciStarts: (repo: Repo) => Promise<readonly CiStart[]>;
    recordCiStart: (repo: Repo, line: CiStart) => Promise<void>;
  };
  agents: Pick<AgentRequests, 'start'>;
  github: Pick<GitHub, 'headRuns' | 'pull' | 'pausedUntil'>;
  /** Where sessions work, read anew. */
  sessions: () => Promise<Presence>;
  settings: () => Promise<Settings>;
  now?: () => number;
};

/**
 * Whether a session has its issue in hand, so no other agent may start on it. A `blocked` one has not, by the owner's decision: many end with
 * a request to review the pull request, whose failing CI or conflict would wait for the answer.
 */
export const holds = (session: Session) => ['started', 'working', 'waiting'].includes(session.state)
  || ['plan-review', 'code-review', 'mockups', 'fixing-ci', 'fixing-conflict'].includes(session.phase ?? '');

/** The workflow's name is data: it is quoted and cut to keep the launcher's single line. */
export function ciContext(pr: number, head: string, run: Pick<Failure, 'id' | 'workflow' | 'url'>) {
  const clean = (value: string) => value.replace(/[\p{Cc}\u2028\u2029]/gu, ' ');
  const prefix = `CI failed on PR #${pr} at ${head.slice(0, 7)}: workflow `;
  const url = clean(run.url);
  const after = (link: string) => `, run ${run.id}${link && ` ${link}`}. Fix it and update the PR.`;
  // A link too long to leave room for the name is left out: the run's number says enough.
  const suffix = after(url.length <= 150 ? url : '');
  const limit = CONTEXT - prefix.length - suffix.length;
  const name = clean(run.workflow);
  let quoted = JSON.stringify(name);
  if (quoted.length > limit) quoted = JSON.stringify(name.slice(0, Math.floor((limit - 3) / 2)) + '…');
  return prefix + quoted + suffix;
}

export class CiFixer {
  private readonly options: Options;
  private readonly now: () => number;
  private fixes = new Map<string, CiFix[]>();
  /** The runs of each pull request's head. `current` says they were read for the snapshot at `fetchedAt`. */
  private heads = new Map<string, Head>();
  private reading = new Set<string>();
  /** One start at a time per repository, and the head it is for. */
  private starting = new Map<string, { pr: number; head: string }>();
  /** Heads whose start failed: they are not tried again while the dashboard runs. */
  private refused = new Map<string, { head: string; reason: string }>();
  /** Starts put off until the next snapshot. */
  private deferred = new Map<string, number | undefined>();
  private turn: Promise<void> = Promise.resolve();
  private complained = '';

  constructor(options: Options) { this.options = options; this.now = options.now ?? Date.now; }

  /** Where each failing issue pull request of a repository stands, as of the last scan. */
  state(folder: string) { return this.fixes.get(folder); }

  /** Starts what is due, in the background. */
  scan(repos: RepoSnapshot[], sessions: Session[]): Promise<void> {
    return this.turn = this.turn.then(() => this.decideAll(repos, sessions))
      .catch(error => this.complain((error as Error).message));
  }

  private complain(message: string) {
    if (message !== this.complained) console.error('Dashboard CI fix:', message);
    this.complained = message;
  }

  private async decideAll(repos: RepoSnapshot[], sessions: Session[]) {
    let settings: Settings;
    try { settings = await this.options.settings(); }
    catch (error) {
      // With no settings to go by, every failure is the owner's.
      this.fixes.clear();
      throw error;
    }
    for (const repo of repos) {
      // A stale repository keeps what was last known about it.
      if (repo.stale || repo.fetchedAt === undefined) continue;
      const failing = (repo.prs ?? []).flatMap(pr => {
        const issue = pr.checks === 'fail' && pr.head ? issuePr(repo, pr) : undefined;
        return issue ? [{ pr, issue }] : [];
      });
      const starts = failing.length ? await this.options.refresh.ciStarts(repo) : [];
      this.fixes.set(repo.folder, failing.map(({ pr, issue }) => this.decide(repo, pr, issue, starts, sessions, settings)));
    }
  }

  private decide(repo: RepoSnapshot, pr: MergePr, issue: WorkIssue, starts: readonly CiStart[], sessions: Session[],
    settings: Settings): CiFix {
    const { autoFix, attempts: limit } = ciSettings(settings);
    const head = pr.head!;
    const key = `${slug(repo)}#${pr.number}`;
    const own = starts.filter(start => start.pr === pr.number);
    const onIssue = sessions.filter(session => session.repo === repo.folder && session.issue === issue.number)
      .sort((a, b) => b.at - a.at);
    const held = onIssue.some(session => session.phase !== 'done' && holds(session));
    const last = this.heads.get(key);
    const known = last?.head === head ? last : undefined;
    // Until the new read is back, the last answer for this head stands: an owner's failure must not flicker.
    const runs = known?.runs;
    const failure = runs?.failures.find(run => run.conclusion === 'failure');
    const started = own.find(start => start.head === head);
    const fix = (stage: CiFix['stage'], more: Partial<CiFix> = {}): CiFix => ({ pr: pr.number, head, issue: issue.number,
      stage, attempts: own.length, limit, workflow: failure?.workflow || undefined, url: failure?.url || undefined,
      ...more });

    if (!autoFix || limit === 0) return fix('off');
    if (pr.fork) return fix('skipped', { reason: 'it comes from a fork' });
    if (skipped(pr.labels)) return fix('skipped', { reason: `labeled ${SKIP_LABEL}` });
    const inFlight = this.starting.get(slug(repo));
    if (inFlight?.pr === pr.number && inFlight.head === head) return fix('starting');
    if (started) {
      const stage = held ? 'fixing' : this.now() - started.at < FIX_WINDOW ? 'starting' : 'used';
      return fix(stage, { host: started.host });
    }
    const refused = this.refused.get(key);
    if (refused?.head === head) return fix('failed', { reason: refused.reason });
    if (own.length >= limit) return fix('out');
    if (held) return fix('held');
    const enabled = (id: SessionHost) => (settings.agents[id] as { enabled?: boolean } | undefined)?.enabled === true;
    const host = onIssue[0]?.host ?? (['claude', 'codex'] as const).find(enabled);
    if (!host) return fix('failed', { reason: 'Enable Claude or Codex under Update first' });
    if (!known || known.fetchedAt !== repo.fetchedAt) this.read(repo, key, head);
    if (!runs) return fix('checking');
    if (runs.unfinished) return fix('pending');
    if (!failure) return fix('skipped', { reason: 'no failed workflow run' });
    // A start takes runs read for this snapshot, not the last answer.
    const entry = this.heads.get(key);
    if (!entry?.current || entry.fetchedAt !== repo.fetchedAt) return fix('checking');
    if (this.starting.has(slug(repo)) || this.options.github.pausedUntil(repo.host)) return fix('checking');
    if (this.deferred.has(key) && this.deferred.get(key) === repo.fetchedAt) return fix('checking');

    this.starting.set(slug(repo), { pr: pr.number, head });
    void this.start(repo, pr, issue, host, failure, enabled('claude'))
      .catch(error => {
        this.refused.set(key, { head, reason: (error as Error).message });
        this.complain((error as Error).message);
      })
      .finally(() => { this.starting.delete(slug(repo)); });
    return fix('starting', { host });
  }

  private read(repo: RepoSnapshot, key: string, head: string) {
    const name = slug(repo);
    if (this.reading.has(name)) return;
    this.reading.add(name);
    const last = this.heads.get(key);
    const entry: Head = { head, fetchedAt: repo.fetchedAt, runs: last?.head === head ? last.runs : undefined, current: false };
    this.heads.set(key, entry);
    // After a failed read the next snapshot reads again.
    void this.options.github.headRuns(repo, head).then(runs => { entry.runs = runs; entry.current = true; })
      .catch(error => this.complain((error as Error).message))
      .finally(() => { this.reading.delete(name); });
  }

  private async start(repo: RepoSnapshot, pr: MergePr, issue: WorkIssue, host: SessionHost, run: Failure, claude: boolean) {
    const key = `${slug(repo)}#${pr.number}`;
    const later = () => { this.deferred.set(key, repo.fetchedAt); };
    // The snapshot can be minutes old, and the last scan seconds: both are looked at again.
    const now = await this.options.github.pull(repo, pr.number).catch(() => undefined);
    if (!now?.open || now.head !== pr.head || now.fork || skipped(now.labels)) return later();
    const presence = await this.options.sessions();
    if ((claude || host === 'claude') && !presence.fresh) return later();
    if (presence.places.some(place => place.repo === repo.folder && place.issue === issue.number && place.working)) return later();

    const at = this.now();
    const reply = await this.options.agents.start({ repo, issue, action: 'resume', host,
      context: ciContext(pr.number, pr.head!, run) });
    if (reply.status === 200 || reply.body.maybe) {
      await this.options.refresh.recordCiStart(repo, { v: 1, at, repo: slug(repo), pr: pr.number, head: pr.head!,
        run: run.id, issue: issue.number, host });
    } else if (/was just started|^GitHub limit reached/.test(reply.body.message)) {
      later();
    } else {
      this.refused.set(key, { head: pr.head!, reason: reply.body.message });
    }
  }
}
