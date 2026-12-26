import { mainCi } from '../../ci';
import { ownerConflicts } from '../../conflict';
import type { Repo } from './state';

export { mainCi, type Ci } from '../../ci';

/** Uncommitted and unpushed work in the main checkout. */
export const changes = (repo: Repo) => (repo.dirty ?? 0) + (repo.ahead ?? 0);

/** The newest GitHub timestamp, or '' when there is none. */
export function lastActivity(repo: Repo): string {
  const times = [
    ...(repo.prs ?? []).map(pr => pr.updatedAt), ...(repo.issues ?? []).map(issue => issue.updatedAt),
    ...(repo.runs ?? []).map(run => run.updatedAt || run.createdAt),
  ];
  return times.reduce<string>((newest, time) => time && (Date.parse(time) || 0) > (Date.parse(newest) || 0) ? time : newest, '');
}

export function needsAttention(repo: Repo): boolean {
  return conflicted(repo) || mainCi(repo) === 'failing' ||
    (repo.prs ?? []).some(pr => pr.labels.some(label => label.toLowerCase() === 'merge:manual') && pr.merge.state === 'ready');
}

export function sortRepos(repos: Repo[]): Repo[] {
  const time = (repo: Repo) => Date.parse(lastActivity(repo)) || 0;
  return [...repos].sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)) ||
    time(b) - time(a) || a.folder.localeCompare(b.folder));
}

/** Whether a conflict needs the owner. One that an agent resolves, or that only concerns two open branches, does not. */
export const conflicted = (repo: Repo) => ownerConflicts(repo).length > 0;
