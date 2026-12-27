/**
 * Resumes a pull request's agent when it conflicts with its base, so that it takes the base in and resolves the conflict.
 * It only decides when to start and who goes first: the agent does the resolving. Two branches that conflict with each other
 * need nothing until one of them has merged.
 */
import { FIX_WINDOW, issuePr } from '../ci.ts';
import { clash, isConflicting, isResolving, mainConflict } from '../conflict.ts';
import { holds, SKIP_LABEL, skipped } from './ciFix.ts';
import { conflictSettings, type Settings } from './settings.ts';
import { slug, type GitHub } from './github.ts';
import type { Presence } from './sessions.ts';
import type { AgentRequests } from './starts.ts';
import type { ConflictFix, ConflictStart, MergePr, Repo, RepoSnapshot, Session, SessionHost, WorkIssue } from '../types.ts';

/** The longest context the dashboard's start takes. */
const CONTEXT = 300;
/** How long a pull request waits for one that should merge first, which may never happen. */
const PATIENCE = 60 * 60_000;
/** What only time holds up. */
const PASSING = ['behind base branch', 'required checks not finished', 'branch protection'];

type Options = {
  refresh: {
    conflictStarts: (repo: Repo) => Promise<readonly ConflictStart[]>;
    recordConflictStart: (repo: Repo, line: ConflictStart) => Promise<void>;
  };
  agents: Pick<AgentRequests, 'start'>;
  github: Pick<GitHub, 'pull' | 'pausedUntil'>;
  /** Where sessions work, read anew. */
  sessions: () => Promise<Presence>;
  settings: () => Promise<Settings>;
  /** Why a tool should start nothing for now, such as its usage limit. */
  wait?: (host: SessionHost) => string | undefined;
  now?: () => number;
};
type Scan = { repo: RepoSnapshot; starts: readonly ConflictStart[]; settings: Settings };

/** Branch and path names are data: they are quoted and cut to keep the launcher's single line. */
export function resolveContext(pr: number, base: string, files: string[] = []) {
  const quote = (value: string, limit: number) => {
    const safe = value.replace(/[\p{Cc}\u2028\u2029]/gu, ' ');
    const text = JSON.stringify(safe);
    return text.length <= limit ? text : JSON.stringify(safe.slice(0, Math.floor((limit - 3) / 2)) + '…');
  };
  const prefix = `PR #${pr} conflicts with ${quote(base, 60)}`;
  const suffix = '. Merge that branch in, resolve the conflict yourself so that both changes keep working, and update the PR.';
  const names = files.length ? ` in ${quote(files.join(', '), CONTEXT - prefix.length - suffix.length - 4)}` : '';
  return prefix + names + suffix;
}

/** Whether a pull request merges by itself soon, as far as GitHub tells. */
const onItsWay = (pr: MergePr) => pr.labels.some(label => label.toLowerCase() === 'merge:auto') && !pr.fork
  && (pr.merge.state !== 'blocked' || pr.merge.reasons.every(reason => PASSING.includes(reason)));

export class ConflictFixer {
  private readonly options: Options;
  private readonly now: () => number;
  private fixes = new Map<string, ConflictFix[]>();
  /** What the last scan of each repository went by. */
  private scans = new Map<string, Scan>();
  /** One start at a time per repository, and the head it is for. */
  private starting = new Map<string, { pr: number; head: string }>();
  /** Heads whose start failed: they are not tried again while the dashboard runs. */
  private refused = new Map<string, { head: string; reason: string }>();
  /** Starts put off until the next snapshot. */
  private deferred = new Map<string, number | undefined>();
  /** Which pull request each one lets go first, and since when. */
  private queued = new Map<string, { ahead: number; since: number }>();
  private turn: Promise<void> = Promise.resolve();
  private complained = '';

  constructor(options: Options) { this.options = options; this.now = options.now ?? Date.now; }

  /** Where each conflicting pull request of a repository stands, as of the last scan. */
  state(folder: string) { return this.fixes.get(folder); }

  /** Whether a conflict of this pull request, also one that only just came up, is its agent's. */
  takes(folder: string, number: number) {
    const scan = this.scans.get(folder);
    const pr = scan?.repo.prs?.find(item => item.number === number);
    return Boolean(scan && pr && !this.refusal(scan, pr));
  }

  /** Starts what is due, in the background. */
  scan(repos: RepoSnapshot[], sessions: Session[]): Promise<void> {
    return this.turn = this.turn.then(() => this.decideAll(repos, sessions))
      .catch(error => this.complain((error as Error).message));
  }

  private complain(message: string) {
    if (message !== this.complained) console.error('Dashboard conflict fix:', message);
    this.complained = message;
  }

  private async decideAll(repos: RepoSnapshot[], sessions: Session[]) {
    let settings: Settings;
    try { settings = await this.options.settings(); }
    catch (error) {
      // With no settings to go by, every conflict is the owner's.
      this.fixes.clear();
      this.scans.clear();
      throw error;
    }
    for (const repo of repos) {
      // A stale repository keeps what was last known about it.
      if (repo.stale || repo.fetchedAt === undefined) continue;
      const scan = { repo, settings, starts: await this.options.refresh.conflictStarts(repo) };
      this.scans.set(repo.folder, scan);
      const fixes: ConflictFix[] = [];
      // In order, so that of two that conflict with each other the older one goes first.
      for (const pr of [...repo.prs ?? []].filter(pr => pr.head && isConflicting(repo, pr)).sort((a, b) => a.number - b.number)) {
        fixes.push(this.decide(scan, pr, sessions, fixes));
      }
      this.fixes.set(repo.folder, fixes);
    }
  }

  private key(repo: Repo, pr: MergePr) { return `${slug(repo)}#${pr.number}`; }

  /** Why no agent may take a pull request on, whatever goes on now. */
  private refusal({ repo, starts, settings }: Scan, pr: MergePr): Pick<ConflictFix, 'stage' | 'reason'> | undefined {
    const { autoFix, attempts } = conflictSettings(settings);
    if (!autoFix || attempts === 0) return { stage: 'off' };
    if (pr.fork) return { stage: 'skipped', reason: 'it comes from a fork' };
    if (skipped(pr.labels)) return { stage: 'skipped', reason: `it is labeled ${SKIP_LABEL}` };
    if (!issuePr(repo, pr)) return { stage: 'skipped', reason: 'it belongs to no single open issue' };
    const refused = this.refused.get(this.key(repo, pr));
    if (refused?.head === pr.head) return { stage: 'failed', reason: refused.reason };
    if (starts.filter(start => start.pr === pr.number).length >= attempts) return { stage: 'out' };
    if (!this.enabled(settings).length) return { stage: 'failed', reason: 'Enable Claude or Codex under Update first' };
  }

  private enabled({ agents }: Settings) {
    return (['claude', 'codex'] as const).filter(id => (agents[id] as { enabled?: boolean } | undefined)?.enabled === true);
  }

  private decide(scan: Scan, pr: MergePr, sessions: Session[], earlier: ConflictFix[]): ConflictFix {
    const { repo, starts, settings } = scan;
    const head = pr.head!;
    const key = this.key(repo, pr);
    const issue = issuePr(repo, pr);
    const own = starts.filter(start => start.pr === pr.number);
    const fix = (stage: ConflictFix['stage'], more: Partial<ConflictFix> = {}): ConflictFix => ({ pr: pr.number, head,
      issue: issue?.number, stage, attempts: own.length, limit: conflictSettings(settings).attempts, ...more });

    const inFlight = this.starting.get(slug(repo));
    if (inFlight?.pr === pr.number && inFlight.head === head) return fix('starting');
    const onIssue = sessions.filter(session => session.repo === repo.folder && issue && session.issue === issue.number)
      .sort((a, b) => b.at - a.at);
    const held = onIssue.some(session => session.phase !== 'done' && holds(session));
    const started = own.find(start => start.head === head);
    if (started) {
      // What an agent pushed at the end of its turn shows only in the next snapshot.
      const unread = onIssue.some(session => session.at > repo.fetchedAt!);
      const stage = held || unread ? 'fixing' : this.now() - started.at < FIX_WINDOW ? 'starting' : 'used';
      return fix(stage, { host: started.host });
    }
    const refusal = this.refusal(scan, pr);
    // The owner can still start it by hand, and then it is not theirs until that agent stops.
    if (held && (refusal?.stage === 'out' || refusal?.stage === 'failed')) return fix('fixing', { host: onIssue.find(holds)?.host });
    if (refusal || !issue) return fix(refusal?.stage ?? 'skipped', { reason: refusal?.reason });
    if (held) return fix('held');
    const ahead = this.first(repo, pr, earlier);
    if (ahead !== undefined) return fix('queued', { ahead });
    const enabled = this.enabled(settings);
    const host = enabled.find(id => id === onIssue[0]?.host) ?? enabled[0];
    const reason = this.options.wait?.(host);
    if (reason) return fix('held', { reason });
    if (inFlight || this.options.github.pausedUntil(repo.host)) return fix('checking');
    if (this.deferred.has(key) && this.deferred.get(key) === repo.fetchedAt) return fix('checking');

    this.starting.set(slug(repo), { pr: pr.number, head });
    void this.start(repo, pr, issue, host, enabled.includes('claude'))
      .catch(error => {
        this.refused.set(key, { head, reason: (error as Error).message });
        this.complain((error as Error).message);
      })
      .finally(() => { this.starting.delete(slug(repo)); });
    return fix('starting', { host });
  }

  /**
   * The pull request to let in first, as this one would conflict with it right after its fix: one that merges by itself, or an
   * older one that is being resolved. One that waits for the owner's Merge holds nothing up.
   */
  private first(repo: RepoSnapshot, pr: MergePr, earlier: ConflictFix[]) {
    const key = this.key(repo, pr);
    const ahead = repo.prs!.find(other => other !== pr && other.head && other.base === pr.base && clash(repo, other, pr)
      && (isConflicting(repo, other) ? isResolving(earlier.find(fix => fix.pr === other.number)) : onItsWay(other)))?.number;
    if (ahead === undefined) { this.queued.delete(key); return; }
    let wait = this.queued.get(key);
    if (wait?.ahead !== ahead) this.queued.set(key, wait = { ahead, since: this.now() });
    return this.now() - wait.since < PATIENCE ? ahead : undefined;
  }

  private async start(repo: RepoSnapshot, pr: MergePr, issue: WorkIssue, host: SessionHost, claude: boolean) {
    const key = this.key(repo, pr);
    const later = () => { this.deferred.set(key, repo.fetchedAt); };
    // The snapshot can be minutes old, and the last scan seconds: both are looked at again.
    const now = await this.options.github.pull(repo, pr.number).catch(() => undefined);
    if (!now?.open || now.head !== pr.head || now.base !== pr.base || now.fork || skipped(now.labels)) return later();
    const presence = await this.options.sessions();
    if (claude && !presence.fresh) return later();
    if (presence.places.some(place => place.repo === repo.folder && place.issue === issue.number && place.working)) return later();

    const at = this.now();
    const reply = await this.options.agents.start({ repo, issue, action: 'resume', host,
      context: resolveContext(pr.number, pr.base!, mainConflict(repo, pr)?.files) });
    if (reply.status === 200 || reply.body.maybe) {
      await this.options.refresh.recordConflictStart(repo, { v: 1, at, repo: slug(repo), pr: pr.number, head: pr.head!,
        issue: issue.number, host });
    } else if (/was just started|^GitHub limit reached/.test(reply.body.message)) {
      later();
    } else {
      this.refused.set(key, { head: pr.head!, reason: reply.body.message });
    }
  }
}
