import type { Pr } from '../plugins/gh-status/types/index.d.ts';
import type { BranchConflict, ConflictFix, RepoSnapshot } from './types.ts';

type Found = Pick<RepoSnapshot, 'flights' | 'defaultBranch' | 'conflictFixes'>;

/** The trial merge that found a pull request's published head to conflict with the published default branch. */
export const mainConflict = (repo: Found, pr: Pick<Pr, 'head' | 'base'>): BranchConflict | undefined =>
  pr.base !== repo.defaultBranch ? undefined : repo.flights?.conflicts.find(({ branches, tips, published }) =>
    published && branches[0] === repo.defaultBranch && tips?.[1] === pr.head);

/** Whether a pull request can't merge as it is. Two branches that only conflict with each other still can, one of them. */
export const isConflicting = (repo: Found, pr: Pick<Pr, 'head' | 'base' | 'conflicts'>) =>
  pr.conflicts || mainConflict(repo, pr) !== undefined;

/** Whether two open pull requests change the same lines. */
export const clash = (repo: Found, a: Pick<Pr, 'head'>, b: Pick<Pr, 'head'>) =>
  repo.flights?.conflicts.some(({ tips }) => tips?.includes(a.head!) && tips.includes(b.head!)) ?? false;

/** The automatic fix of a pull request's head. */
export const conflictFixOf = (repo: Found, pr: Pick<Pr, 'number' | 'head'>) =>
  repo.conflictFixes?.find(fix => fix.pr === pr.number && fix.head === pr.head);

/** Whether the dashboard still works on a conflict; the other stages leave it to the owner. */
export const isResolving = (fix?: ConflictFix) =>
  fix !== undefined && ['checking', 'held', 'queued', 'starting', 'fixing'].includes(fix.stage);

/** The conflicts that need the owner: those of a pull request that no agent takes care of. */
export const ownerConflicts = (repo: Found & Pick<RepoSnapshot, 'prs'>) =>
  (repo.prs ?? []).filter(pr => isConflicting(repo, pr) && !isResolving(conflictFixOf(repo, pr)));
