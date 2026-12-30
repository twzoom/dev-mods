import type { RepoSnapshot } from './types.ts';

export const isManual = (labels: string[]) => labels.some(label => label.toLowerCase() === 'merge:manual');
export const isAuto = (labels: string[]) => labels.some(label => label.toLowerCase() === 'merge:auto');

/** The pull requests Merge ready takes, in its order: only those of the signed-in account, as it pushes to their branches. */
export const readyPrs = (repo: Pick<RepoSnapshot, 'prs' | 'defaultBranch' | 'viewer'>) => (repo.prs ?? [])
  .filter(pr => pr.merge.state === 'ready' && isManual(pr.labels) && pr.author === repo.viewer && !pr.fork && pr.base === repo.defaultBranch)
  .sort((a, b) => a.number - b.number);
