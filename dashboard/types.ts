import type { Issue, Pr, Run } from '../plugins/gh-status/types/index.d.ts';

export type Repo = { folder: string; host: string; owner: string; name: string };
export type RepoSnapshot = Repo & {
  branch?: string; ahead?: number; behind?: number; dirty?: number; branches?: string[]; revision?: string;
  worktrees?: { folder?: string; branch?: string; revision?: string }[];
  runs?: Run[]; prs?: Pr[]; issues?: (Issue & { inWork: boolean; notes: string[] })[];
  fetchedAt?: number; stale?: boolean;
};
export type Quota = { remaining: number; limit: number; reset: number };
export type Budgets = Record<string, Record<string, Quota>>;
