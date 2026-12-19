import type { Issue, Pr, Run } from '../plugins/gh-status/types/index.d.ts';
import type { MergeStatus } from '../plugins/gh-status/hooks/gh.ts';

export type Repo = { folder: string; host: string; owner: string; name: string };
export type WorkIssue = Issue & { inWork: boolean; notes: string[] };
export type MergePr = Pr & { merge: MergeStatus };
export type MergeResult = { merged: boolean; message: string };
/** `differs` says how the item differs from py-flow. */
export type SetupItem = { label: string; value: string; details?: string[]; differs?: string };
export type SetupSection = { title: string; items: SetupItem[] };
export type RepoSetup = { branch: string; revision: string; sections: SetupSection[]; differences: number };
export type RepoSnapshot = Repo & {
  branch?: string; ahead?: number; behind?: number; dirty?: number; branches?: string[]; revision?: string;
  worktrees?: { folder?: string; branch?: string; revision?: string }[];
  defaultBranch?: string; runs?: Run[]; prs?: MergePr[]; issues?: WorkIssue[];
  fetchedAt?: number; stale?: boolean; setup?: RepoSetup; setupError?: string;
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
export type InboxKind = 'agent-waiting' | 'agent-review' | 'pr-ready' | 'ci-failing';
export type InboxAction =
  | { type: 'agents' }
  | { type: 'merge'; folder: string; number: number; head: string }
  | { type: 'link'; url: string };
/** Something that needs the owner. The id stays the same as long as its cause does. */
export type InboxItem = {
  id: string; kind: InboxKind; title: string; since: number; action: InboxAction;
  /** A discovered repository's folder; `place` names a session's folder outside one. */
  repo?: string; place?: string; number?: number;
};
export type Quota = { remaining: number; limit: number; reset: number };
export type Budgets = Record<string, Record<string, Quota>>;
