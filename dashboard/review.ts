/** Decides how an agent learns of a review of its pull request, for the page and the server alike. */
import { issuePr } from './ci.ts';
import type { RepoSnapshot, Session, SessionHost } from './types.ts';

/** The most a start adds to its prompt. */
const CONTEXT = 300;

/** The open issue whose agent works on a pull request. */
export function reviewIssue(repo: Pick<RepoSnapshot, 'folder' | 'issues' | 'prs'>, number: number, sessions: Session[] = []): number | undefined {
  const pr = repo.prs?.find(item => item.number === number);
  if (!pr) return;
  const issue = issuePr(repo, pr)?.number ?? sessions.find(session => session.repo === repo.folder && session.pr === number)?.issue;
  return repo.issues?.some(item => item.number === issue) ? issue : undefined;
}

/**
 * `wait`: an agent is in a turn or asks something. `reply`: the message goes on in this session. `start`: a new one, with the CLI
 * of the last. `away`: only the owner can tell the agent, in its terminal.
 */
export type Next = { kind: 'wait' | 'reply' | 'away'; session: Session } | { kind: 'start'; host?: SessionHost };

export function nextFor(all: Session[], folder: string, issue: number): Next {
  const sessions = all.filter(session => session.repo === folder && session.issue === issue && !session.limited).sort((a, b) => b.at - a.at);
  const working = sessions.find(session => session.group === 'working' || session.phase === 'blocked' && session.state === 'working');
  if (working) return { kind: 'wait', session: working };
  const live = sessions.filter(session => session.state !== 'ended');
  const [session] = live.length ? live : sessions;
  if (live.length > 1 || (live.length && session.terminal)) return { kind: 'away', session };
  if (session?.replies) return { kind: 'reply', session };
  if (live.length) return { kind: session.state === 'waiting' ? 'wait' : 'away', session };
  return { kind: 'start', host: session?.host };
}

/** What the agent is told. A start takes one short line. */
export function reviewText(pr: number, reviews: { id: number; url: string }[], line: boolean): string {
  const [first] = reviews;
  const rest = 'Read its summary and all of its line comments, change what they ask for and update the PR.';
  const many = 'Read the summary and all line comments of each, change what they ask for and update the PR.';
  const say = (where: string) => (reviews.length > 1 ? [`I posted ${reviews.length} reviews on PR #${pr}, the first one is ${where}`, many]
    : [`I reviewed PR #${pr}: ${where}`, rest]).join(line ? ' ' : '\n');
  const text = say(first.url);
  return line && text.length > CONTEXT ? say(`review ${first.id}`) : text;
}
