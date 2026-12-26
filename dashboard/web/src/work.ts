import { issuePr } from '../../ci';
import { liveAgent } from './sessions';
import type { InboxItem, InboxKind, Pr, Repo, Session, WorkIssue } from './state';

/** Where a piece of work stands, in the order the board shows it. */
export type Stage = 'needs' | 'working' | 'pr' | 'paused' | 'todo' | 'done';
export const stages: { id: Stage; title: string }[] = [
  { id: 'needs', title: 'Needs you' }, { id: 'working', title: 'Agents working' }, { id: 'pr', title: 'Pull requests' },
  { id: 'paused', title: 'Paused' }, { id: 'todo', title: 'Not started' }, { id: 'done', title: 'Finished' },
];

/**
 * One row: an issue with its agents, pull requests and what it asks of the owner. A pull request or session without
 * an issue, and an Inbox item that belongs to neither, is a row of its own.
 */
export type WorkItem = {
  key: string; repo?: Repo; place: string; number?: number; title: string; url?: string;
  issue?: WorkIssue; prs: Pr[]; sessions: Session[]; asks: InboxItem[]; stage: Stage; at: number;
};

/** The most pressing first: it names the row's status and its main action. */
const urgency: InboxKind[] = ['agent-waiting', 'mockups', 'review-sent', 'pr-ready', 'agent-resume', 'agent-stalled', 'ci-failing', 'conflict', 'merge-stopped', 'batch', 'update-failed', 'agent-cache', 'batch-limit'];
const rank = (kind: InboxKind) => (urgency.indexOf(kind) + 1) || urgency.length + 1;

const time = (text?: string) => Date.parse(text ?? '') || 0;
/** The row of an issue, and the box of the files for its agent. */
export const issueKey = (folder: string, number: number) => `${folder}#${number}`;

/** A title for an issue that is not in the open list, from the branch its agent works on. */
function branchTitle(branch?: string) {
  const words = /^issue\/\d+-(.+)$/.exec(branch ?? '')?.[1].replaceAll('-', ' ');
  return words && words[0].toUpperCase() + words.slice(1);
}

/** The row of a session that belongs to no issue. */
export const sessionKey = ({ host, id }: Pick<Session, 'host' | 'id'>) => `session:${host}:${id}`;

function stageOf({ issue, prs, sessions, asks, repo }: WorkItem): Stage {
  if (asks.some(ask => !ask.fixing) || sessions.some(session => session.group === 'needs-input')) return 'needs';
  if (asks.length || sessions.some(session => session.group === 'working')) return 'working';
  if (prs.length) return 'pr';
  if (!issue) return sessions.some(session => session.group === 'review') ? 'paused' : 'done';
  const live = liveAgent(sessions, repo!.folder, issue.number);
  if (live) return live.group === 'completed' ? 'done' : 'paused';
  return issue.inWork ? 'paused' : 'todo';
}

const sessionOrder = { 'needs-input': 0, working: 1, review: 2, completed: 3 };

export function workItems({ repos, sessions = [], inbox = [] }: { repos: Repo[]; sessions?: Session[]; inbox?: InboxItem[] }): WorkItem[] {
  const items = new Map<string, WorkItem>();
  function add(key: string, more: Partial<WorkItem> & Pick<WorkItem, 'place' | 'title'>) {
    let item = items.get(key);
    if (!item) items.set(key, item = { key, prs: [], sessions: [], asks: [], stage: 'done', at: 0, ...more });
    return item;
  }
  const byFolder = new Map(repos.map(repo => [repo.folder, repo]));
  const page = (repo: Repo | undefined, number: number) =>
    repo && `https://${repo.host}/${repo.owner}/${repo.name}/issues/${number}`;
  const forIssue = (folder: string, number: number, title: string) => add(issueKey(folder, number), {
    repo: byFolder.get(folder), place: folder, number, title, url: page(byFolder.get(folder), number) });

  for (const repo of repos) {
    for (const issue of repo.issues ?? []) {
      add(issueKey(repo.folder, issue.number), { repo, place: repo.folder, number: issue.number, title: issue.title, url: issue.url, issue });
    }
  }
  const bySession = new Map<Session, WorkItem>();
  for (const session of sessions) {
    // Without an issue the branch of the main checkout says nothing about the session.
    const title = (session.issue ? undefined : session.title) ?? branchTitle(session.branch) ?? branchTitle(session.closedPr?.branch) ?? session.title ?? session.name ?? 'Agent session';
    const item = session.repo && session.issue ? forIssue(session.repo, session.issue, title)
      : add(sessionKey(session), { repo: byFolder.get(session.repo ?? ''),
        place: session.repo ?? session.folder ?? 'Unknown folder', title });
    item.sessions.push(session);
    bySession.set(session, item);
  }
  const byPr = new Map<string, WorkItem>();
  for (const repo of repos) {
    for (const pr of repo.prs ?? []) {
      const number = issuePr(repo, pr)?.number ?? sessions.find(session => session.repo === repo.folder && session.pr === pr.number)?.issue;
      const item = number ? forIssue(repo.folder, number, pr.title)
        : add(`${repo.folder}!${pr.number}`, { repo, place: repo.folder, number: pr.number, title: pr.title, url: pr.url });
      item.prs.push(pr);
      byPr.set(`${repo.folder}!${pr.number}`, item);
    }
  }
  /** The row an Inbox item belongs to: its session's, its pull request's or its issue's. */
  function owner({ id, kind, repo, number, action }: InboxItem) {
    if (kind === 'agent-cache') {
      const session = sessions.find(item => id === `${kind}:${item.host}:${item.id}:${item.idleSince}`);
      return session && bySession.get(session);
    }
    if (kind === 'agent-waiting' || kind === 'agent-resume' || kind === 'agent-stalled' || kind === 'mockups') {
      // What an agent waits for ends its item's ID, so that each question is an item of its own.
      const session = sessions.find(item => id === `${kind}:${item.host}:${item.id}` || id.startsWith(`${kind}:${item.host}:${item.id}:`)
        || (action.type === 'link' && kind === 'mockups' && item.mockupsUrl === action.url));
      return session && bySession.get(session);
    }
    if (!repo || !number) return;
    if (kind === 'batch') return items.get(issueKey(repo, number));
    return byPr.get(`${repo}!${number}`);
  }
  for (const ask of inbox) {
    const item = owner(ask) ?? add(`ask:${ask.id}`, { repo: byFolder.get(ask.repo ?? ''), place: ask.repo ?? ask.place ?? '',
      number: ask.number, title: ask.title });
    item.asks.push(ask);
  }
  for (const item of items.values()) {
    item.asks.sort((a, b) => Number(a.fixing ?? false) - Number(b.fixing ?? false) || rank(a.kind) - rank(b.kind));
    item.sessions.sort((a, b) => sessionOrder[a.group] - sessionOrder[b.group] || b.at - a.at);
    item.stage = stageOf(item);
    const signs = [...item.asks.map(ask => ask.since), ...item.sessions.map(session => session.at)];
    item.at = signs.length ? Math.max(...signs) : Math.max(time(item.issue?.updatedAt), ...item.prs.map(pr => time(pr.updatedAt)));
  }
  return [...items.values()];
}

/** The sessions worth naming on a row: those not over, or all of a finished one. */
export const shownSessions = (item: WorkItem) =>
  item.stage === 'done' ? item.sessions : item.sessions.filter(session => session.group !== 'completed');

/** The sessions the owner can answer from the row: any that asks something, and the one that a message would go on with. */
export function answerable({ sessions }: WorkItem) {
  const alive = sessions.filter(session => !session.limited && session.state !== 'ended');
  const resting = sessions.filter(session => session.replies && alive.every(other => other === session)).sort((a, b) => b.at - a.at);
  return sessions.filter(session => session.asks?.length || session === resting[0]);
}

/**
 * Whether an agent in a turn could be answered here later, so that files can wait for it. One in a terminal, or that the
 * dashboard can't reach, never takes a message from the page.
 */
export const holdsForAgent = (item: WorkItem) => item.sessions.some(({ host, state, limited, terminal, phase, actions }) =>
  (state === 'started' || state === 'working' || state === 'waiting') && !limited && !terminal
  && phase !== 'pr-closed' && phase !== 'done' && (host === 'codex' || actions?.includes('stop')));

/** Whether a session still holds the issue, so that no second agent starts on it. */
export const hasAgent = (item: WorkItem) => item.sessions.some(session => !session.limited && session.state !== 'ended');

const isReady = (item: WorkItem) => item.prs.some(pr => pr.merge.state === 'ready');

/** The rows of one stage: newest first, and pull requests that can merge before the others. */
export const inStage = (items: WorkItem[], stage: Stage) => items.filter(item => item.stage === stage)
  .sort((a, b) => (stage === 'pr' ? Number(isReady(b)) - Number(isReady(a)) : 0) || b.at - a.at || a.key.localeCompare(b.key));

/** The rows each tab of the board shows. */
export const tabRows = {
  home: () => true,
  inbox: (item: WorkItem) => item.stage === 'needs',
  agents: (item: WorkItem) => item.sessions.length > 0,
  pulls: (item: WorkItem) => item.prs.length > 0,
  issues: (item: WorkItem) => item.stage === 'todo',
};
/** What a tab counts. Finished agents stay listed but are not counted. */
export const tabCounts = (items: WorkItem[]) => ({
  inbox: items.filter(tabRows.inbox).length,
  agents: items.filter(item => tabRows.agents(item) && item.sessions.some(session => session.group !== 'completed')).length,
  pulls: items.filter(tabRows.pulls).length,
  issues: items.filter(tabRows.issues).length,
});

export function matches(item: WorkItem, text: string, folder: string) {
  if (folder && item.place !== folder) return false;
  const words = text.trim().toLowerCase().split(/\s+/);
  const own = [item.place, item.number && `#${item.number}`, item.title, ...item.prs.map(pr => `#${pr.number} ${pr.title}`)].join(' ').toLowerCase();
  return words.every(word => own.includes(word));
}
