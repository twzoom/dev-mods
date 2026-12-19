import type { Issue, Pr, Run } from '../plugins/gh-status/types/index.d.ts';
import type { MergeStatus } from '../plugins/gh-status/hooks/gh.ts';

export type Repo = { folder: string; host: string; owner: string; name: string };
export type WorkIssue = Issue & { inWork: boolean; notes: string[] };
export type MergePr = Pr & { merge: MergeStatus };
export type MergeResult = { merged: boolean; message: string };
export type RepoSnapshot = Repo & {
  branch?: string; ahead?: number; behind?: number; dirty?: number; branches?: string[]; revision?: string;
  worktrees?: { folder?: string; branch?: string; revision?: string }[];
  defaultBranch?: string; runs?: Run[]; prs?: MergePr[]; issues?: WorkIssue[];
  fetchedAt?: number; stale?: boolean;
};
export type SessionHost = 'claude' | 'codex';
export type SessionState = 'started' | 'working' | 'waiting' | 'finished' | 'ended';
export type SessionGroup = 'needs-input' | 'review' | 'working' | 'completed';
export type Session = {
  host: SessionHost; id: string; state: SessionState; group: SessionGroup; last: string; at: number;
  repo?: string; issue?: number; branch?: string; worktree?: string; folder?: string;
  notification?: string; name?: string;
  /** The host reports only start and stop, so the session never shows as waiting. */
  limited: boolean;
};
export type Quota = { remaining: number; limit: number; reset: number };
export type Budgets = Record<string, Record<string, Quota>>;
