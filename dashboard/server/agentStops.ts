/**
 * Stops agents that are over: an issue's agent when its pull request closes, merged or not, and any agent that is complete and
 * left nothing for the owner. It never touches a session that is open in a terminal.
 */
import { hasWork, SETTLE } from '../waits.ts';
import type { Look } from './batches.ts';
import type { Reply, Terminals } from './starts.ts';
import type { ActivityLine, Repo, RepoSnapshot, Session, SessionHost } from '../types.ts';

type Options = {
  /** The sessions after asking `claude agents` again. */
  look: () => Promise<Look>;
  /** Stops the session unless `ready` says no, while no message can reach it. Then it answers 409. */
  act: (host: SessionHost, id: string, ready: () => Promise<boolean>) => Promise<Reply>;
  log: (repo: Repo, line: Omit<ActivityLine, 'v' | 'at'>) => Promise<void>;
  /** The terminals that are open now; nothing when that can't be read. */
  terminals: () => Promise<Terminals | undefined>;
  now?: () => number;
};
type Why = 'pr-closed' | 'complete';
type Due = { session: Session; repo: RepoSnapshot; why: Why; key: string };

/** The owner may answer right after reading, so a complete agent stays for this long. */
export const COMPLETE = 5 * 60_000;
/** One in a terminal can stay there for hours, and each look runs two commands. */
const AGAIN = 60_000;
/** How much of the end of a message counts, as options or a remark can follow the question. */
const END = 2000;

/** Whether the agent's last words ask the owner something. A question mark inside an address is none. */
export const asksOwner = (message: string) => /\?["'”’)\]*_`]*(\s|$)/.test(message.slice(-END));

const keyOf = (session: Session, why: Why) => `${session.host}:${session.id}:${why === 'complete' ? `at ${session.at}` : session.closedPr?.number}`;

/** Whether the dashboard started the session for the issue of its closed pull request. `at` is when its state was read. */
function prClosed(session: Session, repo: Pick<Repo, 'name'>, at: number) {
  if (session.phase !== 'pr-closed' || !session.closedPr || session.issue === undefined) return false;
  // The owner started it for something else.
  if (session.title !== undefined) return false;
  // A turn in progress may be the agent's own merge and cleanup: it is stopped once the turn ends.
  if (session.state === 'started' || session.state === 'working') return false;
  // It may have asked for something only the owner can do, which Claude Code tells a moment later. A later scan decides.
  if (session.host === 'claude' && at - session.at < SETTLE) return false;
  // The launcher names its Claude sessions `<repo>-<issue>`.
  return session.host !== 'claude' || session.name === `${repo.name}-${session.issue}`;
}

/** Whether nothing is left, for the agent or for the owner. In doubt there is. */
function complete(session: Session, repo: RepoSnapshot, at: number) {
  // The lists of issues and pull requests must be from after its turn, which can have opened one.
  if (repo.stale || (repo.fetchedAt ?? 0) < session.at) return false;
  const claude = session.host === 'claude';
  const rests = session.state === 'finished' && !session.blank && !session.asks?.length && at - session.at >= COMPLETE;
  const nothingRuns = session.waits?.state === 'none' && !session.waits.scheduled;
  // The phase alone says too little: a first pull request can merge, or one close, while the issue goes on.
  const issueOver = (session.phase === 'done' || session.phase === 'pr-closed')
    && repo.issues !== undefined && !repo.issues.some(issue => issue.number === session.issue);
  // Codex never says that it is done.
  const noIssue = claude && session.phase === 'idle' && session.issue === undefined;
  // Without an issue only the branch tells of a pull request.
  const noPr = session.pr === undefined && repo.prs !== undefined && !repo.prs.some(pr => !pr.fork && pr.branch === session.branch);
  return rests && nothingRuns && (issueOver || noIssue) && noPr && (!claude || session.complete === true)
    && session.message !== undefined && !asksOwner(session.message);
}

export class AgentStops {
  private readonly options: Options;
  /** One attempt per session and pull request, or turn, while the dashboard runs. */
  private tried = new Set<string>();
  /** When to look again at those that are due but open in a terminal. */
  private later = new Map<string, number>();
  private running?: Promise<void>;

  constructor(options: Options) { this.options = options; }

  private now() { return (this.options.now ?? Date.now)(); }

  /** Why the session is to be stopped, as far as its row tells. */
  private why(session: Session, repo: RepoSnapshot, at: number): Why | undefined {
    // It asks the owner something while its turn, subagents or commands go on.
    if (hasWork(session) || session.limited || !session.actions?.includes('stop')) return;
    return prClosed(session, repo, at) ? 'pr-closed' : complete(session, repo, at) ? 'complete' : undefined;
  }

  /** Stops what is due, in the background. A scan that finds one under way leaves it be. */
  scan(repos: RepoSnapshot[], sessions: Session[]): Promise<void> {
    if (this.running) return this.running;
    const at = this.now();
    for (const [key, until] of this.later) if (until <= at) this.later.delete(key);
    const due = sessions.flatMap(session => {
      const repo = repos.find(item => item.folder === session.repo);
      const why = repo && this.why(session, repo, at);
      const key = why && keyOf(session, why);
      return key && !this.tried.has(key) && !this.later.has(key) ? [{ session, repo, why, key }] : [];
    });
    if (!due.length) return Promise.resolve();
    return this.running = this.each(due)
      .catch(error => console.error('Dashboard agent stop:', (error as Error).message))
      .finally(() => { this.running = undefined; });
  }

  private async each(due: Due[]) {
    for (const [index, item] of due.entries()) {
      if (await this.stop(item)) continue;
      // What holds this one holds every other one of its CLI, and each look takes seconds.
      for (const { session, key } of due.slice(index)) if (session.host === item.session.host) this.later.set(key, this.now() + AGAIN);
      return;
    }
  }

  /** Answers false when no session of its CLI can be stopped now. */
  private async stop({ session, repo, why, key }: Due): Promise<boolean> {
    const { host, id } = session;
    let held = false;
    /** Each stop takes seconds, so everything is read again for each session. */
    const ready = async () => {
      const at = this.now();
      const { read, sessions } = await this.options.look();
      const row = sessions.find(item => item.host === host && item.id === id);
      // Without a fresh answer from `claude agents` a Claude session may be stale: the next scan asks again.
      if (!row || host === 'claude' && !read || this.why(row, repo, at) !== why || keyOf(row, why) !== key) return false;
      // Read last, as the owner can open one at any moment.
      const terminals = await this.options.terminals();
      // The owner can have any agent open in Claude's own list.
      held = !terminals || host === 'claude' && terminals.list;
      if (!held && !terminals!.on(host, id)) return true;
      this.later.set(key, at + AGAIN);
      return false;
    };
    this.tried.add(key);
    let error: string | undefined;
    try {
      const reply = await this.options.act(host, id, ready);
      // The owner's own action on it, or a change since the scan: a later one decides again.
      if (reply.status === 404 || reply.status === 409) { this.tried.delete(key); return !held; }
      if (reply.status !== 200) error = reply.body.message;
    } catch (problem) { error = (problem as Error).message; }
    const { closedPr, issue } = session;
    await this.options.log(repo, { kind: 'agent-stop', via: why, ...why === 'pr-closed' && { branch: closedPr!.branch, pr: closedPr!.number, merged: closedPr!.merged },
      ...issue !== undefined && { issue }, host, ...error && { error: error.slice(0, 300) } });
    return true;
  }
}
