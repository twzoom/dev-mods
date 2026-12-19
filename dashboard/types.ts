import type { Issue, Pr, Run } from '../plugins/gh-status/types/index.d.ts';

export type Repo = { folder: string; host: string; owner: string; name: string };
export type RepoSnapshot = Repo & {
  branch?: string; ahead?: number; behind?: number; dirty?: number; branches?: string[]; revision?: string;
  worktrees?: { folder?: string; branch?: string; revision?: string }[];
  runs?: Run[]; prs?: Pr[]; issues?: (Issue & { inWork: boolean; notes: string[] })[];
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
