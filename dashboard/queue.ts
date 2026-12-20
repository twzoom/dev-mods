import type { RepoSnapshot } from './types.ts';

export const isManual = (labels: string[]) => labels.some(label => label.toLowerCase() === 'merge:manual');

/** The pull requests Merge ready takes, in its order. */
export const readyPrs = (repo: Pick<RepoSnapshot, 'prs' | 'defaultBranch'>) => (repo.prs ?? [])
  .filter(pr => pr.merge.state === 'ready' && isManual(pr.labels) && !pr.fork && pr.base === repo.defaultBranch)
  .sort((a, b) => a.number - b.number);
