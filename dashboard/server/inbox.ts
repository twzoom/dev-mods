import { failingRun } from '../ci.ts';
import { isManual } from '../queue.ts';
import type { BatchIssueView, InboxItem, InboxKind, RepoSnapshot, Session, ToolsState } from '../types.ts';

type Input = { repos: RepoSnapshot[]; sessions?: Session[]; tools?: ToolsState };

function agents(input: Input, include: (session: Session) => boolean, kind: InboxKind, state: string): InboxItem[] {
  return (input.sessions ?? []).filter(include).map(session => ({
    id: `${kind}:${session.host}:${session.id}`, kind, repo: session.repo, place: session.folder, number: session.issue,
    title: `${session.host === 'codex' ? 'Codex' : 'Claude'} ${state}`, since: session.at, action: { type: 'agents' },
  }));
}

const sentence = (text: string) => text[0].toUpperCase() + text.slice(1);

/** The issues that can't start before this one is done. Each comes after those it waits for. */
function waiting(issues: BatchIssueView[], number: number) {
  const held = new Set([number]);
  for (const issue of issues) if (issue.state === 'waiting' && issue.after.some(item => held.has(item.number))) held.add(issue.number);
  return [...held].slice(1).map(item => `#${item}`);
}

/** One producer per kind. A new kind adds its producer here and its label on the screen. */
const producers: ((input: Input) => InboxItem[])[] = [
  ({ repos }) => repos.flatMap(({ folder, flights, issues }) => (flights?.conflicts ?? []).map(conflict => {
    const targets = flights!.branches.filter(b => conflict.branches.includes(b.name)).flatMap(b =>
      b.issue && issues?.some(issue => issue.number === b.issue) ? [b.issue] : []);
    return {
      id: 'conflict:' + JSON.stringify([folder, ...conflict.branches]), kind: 'conflict' as const, repo: folder,
      title: conflict.branches.join(' and ') + ' conflict in ' + conflict.files.join(', '), since: conflict.since,
      action: { type: 'conflict' as const, folder, conflict, issues: [...new Set(targets)] },
    };
  })),
  input => agents(input, session => session.group === 'needs-input' && session.state === 'waiting', 'agent-waiting', 'is waiting for your answer'),
  input => agents(input, session => session.resume === true, 'agent-resume', 'needs you to resume it'),
  input => [...new Map((input.sessions ?? []).flatMap(session => {
    if (session.phase !== 'mockups' || !session.mockupsUrl) return [];
    const item: InboxItem = { id: `mockups:${session.mockupsUrl}`, kind: 'mockups', repo: session.repo, number: session.issue,
      title: 'Mockups to approve', since: session.at, action: { type: 'link', url: session.mockupsUrl } };
    return [[item.id, item] as const];
  })).values()],
  ({ repos }) => repos.flatMap(repo => (repo.prs ?? [])
    .filter(pr => pr.merge.state === 'ready' && isManual(pr.labels))
    .map(pr => ({
      id: `pr-ready:${repo.folder}#${pr.number}`, kind: 'pr-ready' as const, repo: repo.folder, number: pr.number,
      title: pr.title, since: Date.parse(pr.updatedAt ?? '') || 0,
      action: { type: 'merge' as const, folder: repo.folder, number: pr.number, head: pr.head ?? '' },
    }))),
  ({ repos }) => repos.flatMap(({ folder, prs, mergeRun, mergeStopped: stopped }) =>
    stopped && !mergeRun && prs?.some(pr => pr.number === stopped.pr && pr.head === stopped.head) ? [{
      id: `merge-stopped:${folder}#${stopped.pr}:${stopped.at}`, kind: 'merge-stopped' as const, repo: folder, number: stopped.pr,
      title: `Merge ready stopped: ${stopped.error}`, since: stopped.at, action: { type: 'repo' as const, folder },
    }] : []),
  ({ repos }) => repos.flatMap(repo => {
    const run = failingRun(repo);
    return run ? [{
      id: `ci-failing:${repo.folder}:${run.id}`, kind: 'ci-failing' as const, repo: repo.folder,
      title: `${run.workflow} failed on ${run.branch}`, since: Date.parse(run.updatedAt || run.createdAt) || 0,
      action: { type: 'link' as const, url: run.url },
    }] : [];
  }),
  // An issue that another item already asks for is named here only when others in the batch wait for it.
  ({ repos }) => [...new Map(repos.flatMap(({ folder, batch, batchError }) => {
    const item = { kind: 'batch' as const, repo: folder, action: { type: 'repo' as const, folder } };
    if (batchError) return [{ ...item, id: `batch-file:${folder}`, title: batchError, since: 0 }];
    return (batch?.issues ?? []).flatMap(({ number, reason, ask, pr }) => {
      const held = waiting(batch!.issues, number);
      if (!ask || (ask.elsewhere && !held.length)) return [];
      const others = held.length ? `${new Intl.ListFormat('en').format(held)} ${held.length > 1 ? 'wait' : 'waits'} for it` : '';
      return [{ ...item, id: `batch:${batch!.id}#${number}:${ask.kind}:${pr ?? '-'}`, number, since: ask.since,
        title: [sentence(reason), others].filter(Boolean).join(' · ') }];
    });
  }).map(item => [item.id, item] as const)).values()],
  ({ tools }) => (tools?.rows ?? []).flatMap(row => row.failure ? [{
    id: `update-failed:${row.id}:${row.failure.at}`, kind: 'update-failed' as const, place: 'Tools',
    title: `${row.name} update failed: ${row.failure.error}`, since: row.failure.at, action: { type: 'tools' as const },
  }] : []),
];

/** Everything that needs the owner, newest first. Derived from each scan, so a gone cause drops its item. */
export const inboxItems = (input: Input): InboxItem[] =>
  producers.flatMap(produce => produce(input)).sort((a, b) => b.since - a.since);
