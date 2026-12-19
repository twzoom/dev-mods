import { failingRun } from '../ci.ts';
import type { InboxItem, InboxKind, RepoSnapshot, Session, SessionGroup } from '../types.ts';

type Input = { repos: RepoSnapshot[]; sessions?: Session[] };

function agents(input: Input, group: SessionGroup, kind: InboxKind, state: string): InboxItem[] {
  return (input.sessions ?? []).filter(session => session.group === group).map(session => ({
    id: `${kind}:${session.host}:${session.id}`, kind, repo: session.repo, place: session.folder, number: session.issue,
    title: `${session.host === 'codex' ? 'Codex' : 'Claude'} ${state}`, since: session.at, action: { type: 'agents' },
  }));
}

/** One producer per kind. A new kind adds its producer here and its label on the screen. */
const producers: ((input: Input) => InboxItem[])[] = [
  input => agents(input, 'needs-input', 'agent-waiting', 'is waiting for your answer'),
  input => agents(input, 'review', 'agent-review', 'finished and is ready for review'),
  ({ repos }) => repos.flatMap(repo => (repo.prs ?? [])
    .filter(pr => pr.merge.state === 'ready' && pr.labels.some(label => label.toLowerCase() === 'merge:manual'))
    .map(pr => ({
      id: `pr-ready:${repo.folder}#${pr.number}`, kind: 'pr-ready' as const, repo: repo.folder, number: pr.number,
      title: pr.title, since: Date.parse(pr.updatedAt ?? '') || 0,
      action: { type: 'merge' as const, folder: repo.folder, number: pr.number, head: pr.head ?? '' },
    }))),
  ({ repos }) => repos.flatMap(repo => {
    const run = failingRun(repo);
    return run ? [{
      id: `ci-failing:${repo.folder}:${run.id}`, kind: 'ci-failing' as const, repo: repo.folder,
      title: `${run.workflow} failed on ${run.branch}`, since: Date.parse(run.updatedAt || run.createdAt) || 0,
      action: { type: 'link' as const, url: run.url },
    }] : [];
  }),
];

/** Everything that needs the owner, newest first. Derived from each scan, so a gone cause drops its item. */
export const inboxItems = (input: Input): InboxItem[] =>
  producers.flatMap(produce => produce(input)).sort((a, b) => b.since - a.since);
