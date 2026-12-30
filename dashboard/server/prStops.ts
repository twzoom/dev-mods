/** Stops an issue's agent when its pull request closes, merged or not. It never touches a session the owner may be driving. */
import { hasWork, SETTLE } from '../waits.ts';
import type { Look } from './batches.ts';
import type { Reply } from './starts.ts';
import type { ActivityLine, Repo, RepoSnapshot, Session, SessionHost } from '../types.ts';

type Options = {
  /** The sessions after asking `claude agents` again. */
  look: () => Promise<Look>;
  act: (host: SessionHost, id: string) => Promise<Reply>;
  log: (repo: Repo, line: Omit<ActivityLine, 'v' | 'at'>) => Promise<void>;
  /** Whether this run opened the session in a terminal. */
  inTerminal: (host: SessionHost, id: string) => boolean;
  now?: () => number;
};

const keyOf = (session: Session) => `${session.host}:${session.id}:${session.closedPr?.number}`;

export class PrStops {
  private readonly options: Options;
  /** One attempt per session and pull request while the dashboard runs. */
  private tried = new Set<string>();
  private running?: Promise<void>;

  constructor(options: Options) { this.options = options; }

  /** Whether the dashboard started the session, and nobody has taken it over. `at` is when its state was read. */
  private eligible(session: Session, repo: Pick<Repo, 'name'>, at: number) {
    if (session.phase !== 'pr-closed' || !session.closedPr || session.issue === undefined) return false;
    // The owner started it for something else.
    if (session.title !== undefined) return false;
    // A turn in progress may be the agent's own merge and cleanup: it is stopped once the turn ends.
    if (session.state === 'started' || session.state === 'working') return false;
    // It may have asked for something only the owner can do, which Claude Code tells a moment later. A later scan decides.
    if (session.host === 'claude' && at - session.at < SETTLE) return false;
    // It asks the owner something while its turn, subagents or commands go on.
    if (hasWork(session)) return false;
    if (session.limited || session.terminal || this.options.inTerminal(session.host, session.id)) return false;
    if (!session.actions?.includes('stop')) return false;
    // The launcher names its Claude sessions `<repo>-<issue>`.
    return session.host !== 'claude' || session.name === `${repo.name}-${session.issue}`;
  }

  private now() { return (this.options.now ?? Date.now)(); }

  /** Stops what is due, in the background. A scan that finds one under way leaves it be. */
  scan(repos: RepoSnapshot[], sessions: Session[]): Promise<void> {
    if (this.running) return this.running;
    const at = this.now();
    const due = (rows: Session[]) => rows.flatMap(session => {
      const repo = repos.find(item => item.folder === session.repo);
      return repo && !this.tried.has(keyOf(session)) && this.eligible(session, repo, at) ? [{ session, repo }] : [];
    });
    if (!due(sessions).length) return Promise.resolve();
    return this.running = this.stop(repos).catch(error => console.error('Dashboard PR stop:', (error as Error).message))
      .finally(() => { this.running = undefined; });
  }

  private async stop(repos: RepoSnapshot[]) {
    const at = this.now();
    const { read, sessions } = await this.options.look();
    for (const session of sessions) {
      const repo = repos.find(item => item.folder === session.repo);
      const key = keyOf(session);
      if (!repo || session.phase !== 'pr-closed' || this.tried.has(key)) continue;
      // Without a fresh answer from `claude agents` a Claude session may be stale: the next scan asks again.
      if (session.host === 'claude' && !read) continue;
      if (!this.eligible(session, repo, at)) continue;
      this.tried.add(key);
      const { number, merged, branch } = session.closedPr!;
      let error: string | undefined;
      try {
        const reply = await this.options.act(session.host, session.id);
        // The owner's own action on it, or a change since the look: the next scan decides again.
        if (reply.status === 404 || reply.status === 409) { this.tried.delete(key); continue; }
        if (reply.status !== 200) error = reply.body.message;
      } catch (problem) { error = (problem as Error).message; }
      await this.options.log(repo, { kind: 'agent-stop', via: 'pr-closed', branch, pr: number, issue: session.issue,
        host: session.host, merged, ...error && { error: error.slice(0, 300) } });
    }
  }
}
