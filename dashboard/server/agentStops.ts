/**
 * Stops agents that are over: an issue's agent when its pull request closes, merged or not, and any agent that is complete and
 * left nothing for the owner. It never touches a session that is open in a terminal.
 */
import { hasWork, SETTLE } from '../waits.ts';
import type { Look } from './batches.ts';
import type { Reply } from './starts.ts';
import type { ActivityLine, Repo, RepoSnapshot, Session, SessionHost } from '../types.ts';

type Options = {
  /** The sessions after asking `claude agents` again. */
  look: () => Promise<Look>;
  act: (host: SessionHost, id: string) => Promise<Reply>;
  log: (repo: Repo, line: Omit<ActivityLine, 'v' | 'at'>) => Promise<void>;
  /** Tells which sessions are open in a terminal now; nothing when that can't be read. */
  terminals: () => Promise<((host: SessionHost, id: string) => boolean) | undefined>;
  now?: () => number;
};
type Why = 'pr-closed' | 'complete';

/** The owner may answer right after reading, so a complete agent stays for this long. */
export const COMPLETE = 5 * 60_000;
/** One in a terminal can stay there for hours, and each look runs two commands. */
const AGAIN = 60_000;
/** How much of the end of a message counts, as options or a remark can follow the question. */
const END = 600;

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
function complete(session: Session, at: number) {
  if (session.state !== 'finished' || session.blank || session.asks?.length || session.pr !== undefined) return false;
  if (at - session.at < COMPLETE) return false;
  // An open issue is not done, whatever its agent says. Codex says nothing, and goes on in no thread that was let go.
  const over = session.phase === 'done' || session.phase === 'pr-closed';
  if (!over && (session.host !== 'claude' || session.phase !== 'idle' || session.issue !== undefined)) return false;
  if (session.host === 'claude' && !session.complete) return false;
  if (session.waits?.state !== 'none' || session.waits.scheduled) return false;
  return session.message !== undefined && !asksOwner(session.message);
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
  private due(session: Session, repo: Pick<Repo, 'name'>, at: number): Why | undefined {
    // It asks the owner something while its turn, subagents or commands go on.
    if (hasWork(session) || session.limited || !session.actions?.includes('stop')) return;
    const why = prClosed(session, repo, at) ? 'pr-closed' : complete(session, at) ? 'complete' : undefined;
    if (!why) return;
    const key = keyOf(session, why);
    return this.tried.has(key) || (this.later.get(key) ?? 0) > at ? undefined : why;
  }

  /** Stops what is due, in the background. A scan that finds one under way leaves it be. */
  scan(repos: RepoSnapshot[], sessions: Session[]): Promise<void> {
    if (this.running) return this.running;
    const at = this.now();
    for (const [key, until] of this.later) if (until <= at) this.later.delete(key);
    const found = sessions.some(session => {
      const repo = repos.find(item => item.folder === session.repo);
      return repo && this.due(session, repo, at);
    });
    if (!found) return Promise.resolve();
    return this.running = this.stop(repos).catch(error => console.error('Dashboard agent stop:', (error as Error).message))
      .finally(() => { this.running = undefined; });
  }

  private async stop(repos: RepoSnapshot[]) {
    const at = this.now();
    const { read, sessions } = await this.options.look();
    // Read last, as the owner can open one at any moment.
    let terminals: ReturnType<Options['terminals']> | undefined;
    for (const session of sessions) {
      const repo = repos.find(item => item.folder === session.repo);
      // Without a fresh answer from `claude agents` a Claude session may be stale: the next scan asks again.
      if (!repo || session.host === 'claude' && !read) continue;
      const why = this.due(session, repo, at);
      if (!why) continue;
      const key = keyOf(session, why);
      const inTerminal = await (terminals ??= this.options.terminals());
      if (!inTerminal || inTerminal(session.host, session.id)) { this.later.set(key, at + AGAIN); continue; }
      this.tried.add(key);
      let error: string | undefined;
      try {
        const reply = await this.options.act(session.host, session.id);
        // The owner's own action on it, or a change since the look: the next scan decides again.
        if (reply.status === 404 || reply.status === 409) { this.tried.delete(key); continue; }
        if (reply.status !== 200) error = reply.body.message;
      } catch (problem) { error = (problem as Error).message; }
      const { closedPr, issue, host } = session;
      await this.options.log(repo, { kind: 'agent-stop', via: why, ...why === 'pr-closed' && { branch: closedPr!.branch, pr: closedPr!.number, merged: closedPr!.merged },
        ...issue !== undefined && { issue }, host, ...error && { error: error.slice(0, 300) } });
    }
  }
}
