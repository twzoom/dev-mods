import type { Issue, Pr, Run } from '../plugins/gh-status/types/index.d.ts';
import type { MergeStatus } from '../plugins/gh-status/hooks/gh.ts';

export type Repo = { folder: string; host: string; owner: string; name: string };
export type FileOverlap = { path: string; branches: string[] };
export type BranchConflict = { branches: [string, string]; files: string[]; since: number; tips?: string[]; published?: boolean };
export type Flights = {
  branches: { name: string; files: string[]; issue?: number }[];
  shared: FileOverlap[];
  conflicts: BranchConflict[];
  landed?: { name: string; head: string; base: string; pr: number; local: boolean; conflicts: BranchConflict[] }[];
};
/** What an open issue waits for: an open issue or pull request that blocks it (`link`) or its own sub-issue (`part`). `repo`: of another repository. */
export type Blocker = { number: number; repo?: string; why: 'link' | 'part' };
export type WorkIssue = Issue & {
  inWork: boolean; notes: string[]; overlaps?: FileOverlap[]; blockers?: Blocker[];
  /** Whether anything else holds it up can't be told. */
  unsure?: true;
};
/** An issue closed as completed or, with `pr`, a merged pull request that belongs to no such issue. */
export type FinishedTask = { number: number; title: string; url: string; at: number; pr?: true };
export type MergePr = Pr & { merge: MergeStatus };
/** `updated`: the branch was brought up to date and is merged later. `untested`: the page may offer to merge the commit as it is. */
export type MergeResult = { merged: boolean; message: string; updated?: true; untested?: true };
/** One line of a repository's activity log: a branch update, a merge, or a Merge ready run that stopped. */
export type ActivityLine = {
  v: 1; at: number; kind: 'update' | 'held' | 'merge' | 'stopped' | 'agent-stop';
  via: 'worktree' | 'github' | 'button' | 'merge-ready' | 'pr-closed' | 'complete' | 'update';
  /** Every line has both, except an `agent-stop` of a complete agent. */
  branch?: string; pr?: number;
  /** An `agent-stop`: the issue of the agent, if it has one, its CLI, and for `pr-closed` whether the pull request was merged. */
  issue?: number; host?: SessionHost; merged?: boolean;
  /** The pull request's commit before, and the commit the update or merge made. */
  head?: string; commit?: string; error?: string;
};
/** One line of a repository's CI log: a Resume the dashboard started for a failed run. `at` is when it was asked for. */
export type CiStart = {
  v: 1; at: number; repo: string; pr: number; head: string; run: number; issue: number; host: SessionHost;
};
/**
 * Where the automatic fix of a failing issue pull request stands. `checking`, `pending`, `held`, `starting` and `fixing`
 * are under way; `off`, `skipped`, `used`, `out` and `failed` leave the failure to the owner.
 */
export type CiStage = 'checking' | 'pending' | 'held' | 'starting' | 'fixing' | 'off' | 'skipped' | 'used' | 'out' | 'failed';
export type CiFix = {
  pr: number; head: string; issue: number; stage: CiStage; attempts: number; limit: number;
  workflow?: string; url?: string; host?: SessionHost; reason?: string;
};
/** One line of a repository's conflict log: a Resume the dashboard started for a pull request that can't merge. */
export type ConflictStart = { v: 1; at: number; repo: string; pr: number; head: string; issue: number; host: SessionHost };
/**
 * Where the automatic fix of a conflicting pull request stands. `checking`, `held`, `queued`, `starting` and `fixing` are
 * under way; `off`, `skipped`, `used`, `out` and `failed` leave the conflict to the owner.
 */
export type ConflictStage = 'checking' | 'held' | 'queued' | 'starting' | 'fixing' | 'off' | 'skipped' | 'used' | 'out' | 'failed';
export type ConflictFix = {
  pr: number; head: string; issue?: number; stage: ConflictStage; attempts: number; limit: number;
  /** While `queued`: the pull request that merges first. */
  ahead?: number; host?: SessionHost; reason?: string;
};
/** What the branch updates are doing. `pull` names branches updated on GitHub that another machine has to pull. */
export type Keeping = {
  updating?: string; held: { branch: string; pr: number; reason: string }[]; pull: { branch: string; pr: number }[];
};
/** A Merge ready run: the pull requests left, the first one being worked on. */
export type MergeRun = { queue: number[]; step: string; stopping?: boolean };
/** What a batch issue waits for: an issue it depends on (`link`), its own sub-issue (`part`) or one that names the same files. */
export type BatchAfter = { number: number; why: 'link' | 'part' | 'files'; files?: string[] };
/** `merged` is final. `at` is when the issue got its state, which is missing while it never left `waiting`. */
export type BatchIssue = {
  number: number; title: string; after: BatchAfter[];
  /** When the owner set this job aside for the rest of this batch. */
  deferred?: number;
  state: 'waiting' | 'starting' | 'started' | 'failed' | 'merged' | 'closed'; at?: number; pr?: number; error?: string;
};
/**
 * One repository's batch as its file holds it. `repo` is `host/owner/name`. With `auto` each issue gets the CLI that Auto picks at
 * its start, and `host` is the owner's last manual choice, which settles a near tie.
 */
export type Batch = {
  v: 1; id: string; repo: string; folder: string; host: SessionHost; auto?: true; at: number; stopped?: number; finished?: number;
  issues: BatchIssue[];
};
/** Why a batch issue needs the owner. `elsewhere`: another Inbox item already asks it. */
export type BatchAsk = { kind: 'agent' | 'stopped' | 'pr' | 'failed' | 'closed'; since: number; elsewhere?: boolean };
export type BatchResolution = { id: string; affected: number[] } & ({ stop: true } | { defer: number });
/** An issue's column: 0 waits for nothing, any other is one after the last it waits for. */
export type BatchIssueView = BatchIssue & {
  lane: number; status: 'waiting' | 'running' | 'asks' | 'done'; reason: string; ask?: BatchAsk;
  /** The usage limit it waits for, and whose it is. */
  hold?: LimitHold; holder?: SessionHost;
};
export type BatchView = Omit<Batch, 'v' | 'repo' | 'issues'> & { issues: BatchIssueView[]; error?: string };
/**
 * What a batch would do. `atOnce` is the machine's cap and `free` how many of its places are left. `warnings` name open
 * dependencies outside the batch, which hold nothing up, and `add` the ones that can be picked too.
 */
export type BatchPlan = { issues: (BatchIssue & { lane: number })[]; atOnce?: number; free?: number; warnings?: string[]; add?: number[] };
/** `differs` says how the item differs from py-flow. */
export type SetupItem = { label: string; value: string; details?: string[]; differs?: string };
export type SetupSection = { title: string; items: SetupItem[] };
export type RepoSetup = { branch: string; revision: string; sections: SetupSection[]; differences: number };
export type RepoSnapshot = Repo & {
  branch?: string; ahead?: number; behind?: number; dirty?: number; branches?: string[]; revision?: string;
  worktrees?: { folder?: string; branch?: string; revision?: string }[];
  /** The account `gh` is signed in to. */
  viewer?: string;
  defaultBranch?: string; runs?: Run[]; prs?: MergePr[]; issues?: WorkIssue[];
  flights?: Flights; flightError?: string; flightPending?: boolean;
  /** What was finished last, newest first. Missing until GitHub told. */
  finished?: FinishedTask[];
  fetchedAt?: number; stale?: boolean; setup?: RepoSetup; setupError?: string;
  /** The newest lines of the log, newest first; `mergeStopped` is the last Merge ready run, if it stopped early. */
  activity?: ActivityLine[]; mergeStopped?: ActivityLine; keeping?: Keeping; mergeRun?: MergeRun; ciFixes?: CiFix[];
  conflictFixes?: ConflictFix[];
  /** The last batch, until the next one replaces it; `batchError` says why its file can't be used. */
  batch?: BatchView; batchError?: string;
  reviews?: ReviewMark[];
};
export type SessionHost = 'claude' | 'codex';
export type SessionState = 'started' | 'working' | 'waiting' | 'finished' | 'ended';
export type SessionGroup = 'needs-input' | 'review' | 'working' | 'completed';
export type SessionPhase = 'plan-review' | 'code-review' | 'mockups' | 'fixing-ci' | 'fixing-conflict' | 'blocked' | 'stalled' | 'pr-open' | 'pr-closed' | 'done' | 'idle' | 'unknown';
/** A pull request that left the open list: when it was merged or closed, and which of the two. */
export type ClosedPr = { pr: number; branch: string; merged: boolean; at: number };
/** Something an agent launched, as its transcript or Codex tells it. Without `endedAt` no end was seen. */
export type Launch = {
  /** The ID its end names. A subagent the turn waits for has it only from the subagent's own files. */
  id?: string; toolUseId: string; kind: 'subagent' | 'command' | 'other';
  type?: string; description?: string; startedAt: number; endedAt?: number;
  result?: 'finished' | 'failed' | 'stopped' | 'unknown';
  /** When a subagent last wrote to its transcript. */
  activeAt?: number;
  /** Only its end was told, so `startedAt` is that same moment. */
  endOnly?: true;
};
/** One thing an agent launched, as the page lists it. */
export type AgentWork = {
  id: string; kind: Launch['kind']; type?: string; description?: string;
  /** `unknown`: it is over, but nothing told how. */
  state: 'running' | 'finished' | 'failed' | 'stopped' | 'unknown';
  startedAt?: number; endedAt?: number;
  /** A running subagent that showed no activity since then for a long time. */
  quietSince?: number;
};
/** After a turn: what the agent waits for. `waking`: it is over, and the next turn should begin any moment. */
export type Waits = {
  state: 'running' | 'waking' | 'stalled' | 'none' | 'unknown';
  /** The oldest that runs, or the last that ended. Without it nothing named what runs. */
  on?: AgentWork;
  /** How many others run. */
  more?: number;
  since?: number;
  /** A scheduled wake-up will start a turn. */
  scheduled?: true;
};
export type Session = {
  host: SessionHost; id: string; state: SessionState; group: SessionGroup; last: string; at: number;
  repo?: string; issue?: number; branch?: string; worktree?: string; folder?: string;
  notification?: string; name?: string;
  /** Only of a session started here without an issue: the start of its prompt. */
  title?: string;
  /** Started without a prompt, and nothing was said in it yet. */
  blank?: true;
  phase?: SessionPhase; mockupsUrl?: string; resume?: boolean;
  /** The open pull request of its issue, whenever it has one. */
  pr?: number;
  /** In `pr-closed`: the issue's pull request, and whether it was merged. */
  closedPr?: { number: number; merged: boolean; branch: string };
  /** Claude Code says that its last turn left nothing to do, for it or for the owner. */
  complete?: true;
  /** Its issue is open. */
  unfinished?: true;
  /** A terminal joined the session, at least once. */
  terminal?: boolean;
  /** When the last turn ended, or stopped to ask, by the session's hook lines; only while it waits. */
  idleSince?: number;
  /** From the warning on: when the prompt cache expires, and then how large the context to write again is. */
  cache?: { expiresAt: number; warnedAt: number; expired: boolean; context?: number };
  /** The host reports only start and stop, so the session never shows as waiting. */
  limited: boolean;
  /** What the owner can do with it here. */
  actions?: SessionAction[];
  /** The owner took it off the page, until something newer happens in it. */
  hidden?: boolean;
  /** What it waits for, when the page can show and answer it. */
  asks?: AgentAsk[];
  /** It asks, but its turn goes on meanwhile. */
  works?: true;
  /** The subagents of the current or last turn and everything it launched that still runs. */
  work?: AgentWork[];
  /** Only after a turn. */
  waits?: Waits;
  /** Its turn ended, so the owner's next message goes on in the same session. `message` is what it said last, also when it takes no reply. */
  replies?: boolean; message?: string;
};
export type AskQuestion = {
  id: string; header?: string; question: string; options: { label: string; description?: string }[];
  /** More than one option may be picked, and an answer in own words is allowed. */
  multi: boolean; other: boolean;
};
/** `sub`: a subagent asks, which the status of its agent does not show. */
export type AgentAsk = { id: string; at: number; sub?: true } & (
  | { kind: 'question'; questions: AskQuestion[] }
  /** `text` is the whole call, with nothing left out. */
  | { kind: 'permission'; tool: string; text: string; reason?: string });
/** The picked labels and own words per question, with the ID of the files shared for one, or the decision on a permission. */
export type AskAnswer = { answers: Record<string, string[]>; shares?: Record<string, string> } | { allow: boolean; reason?: string };
/** The first line of an upload; the bytes of all files follow it in this order. `path` is what lies below the item, empty for a plain file. */
export type DropManifest = {
  /** The share that the items join; without it they start one. */
  share?: string;
  items: { name: string; folder: boolean; files: { path: string[]; size: number }[] }[];
};
/** One dropped file or folder that the dashboard keeps a copy of. */
export type SharedItem = { id: number; name: string; folder: boolean; files: number; size: number };
export type Dropped = { share: string; items: SharedItem[] };
/** The latest Mockups comment of an issue. `missing` counts its images that only GitHub can show. */
export type Mockups = { comment: number; url: string; images: { index: number; label: string }[]; missing: number };
export type MockupImage = { type: string; data: string };
/** The owner's decision on the Mockups comment `comment`, for the agent that waits since `at`. */
export type MockupReview = { comment: number; approve: boolean; text: string; host: SessionHost; id: string; at: number;
  /** The owner knows that going on ends what the agent still runs. */
  ends?: true };
export type ReviewSide = 'LEFT' | 'RIGHT';
/** A changed file of a pull request. Without `patch` GitHub shows no lines of it. */
export type ReviewFile = { path: string; from?: string; status: string; additions: number; deletions: number; patch?: string };
/** A draft comment as it stands on the newest commit. `lost`: its line changed there, or its file left the pull request. */
export type ReviewNote = {
  id: string; rev: number; body: string; path: string; side: ReviewSide; line: number; text: string;
  /** The short commit it was written on, when that is not the newest. */
  commit?: string; lost?: 'line' | 'file';
};
export type ReviewDraft = {
  id: string; summary: string; comments: ReviewNote[];
  /** It was sent, and GitHub has not said whether it took it. */
  locked?: boolean;
  /** The pull request moved on since the draft began: by how many commits, when that is known. */
  newer?: { commits?: number };
};
/** What the owner has done so far on a pull request, for the diff at `head`. `problem`: its file can't be used. */
export type ReviewState = { head: string; rev: number; viewed: string[]; draft?: ReviewDraft; problem?: string };
export type ReviewView = ReviewState & {
  title: string; url: string; open: boolean; branch: string; base: string; commit: string; additions: number; deletions: number;
  /** How many files changed; `files` can be fewer. */
  changed: number; files: ReviewFile[];
};
export type ReviewChange =
  | { type: 'add'; head: string; path: string; side: ReviewSide; line: number; body: string }
  | { type: 'edit'; id: string; rev: number; body: string }
  | { type: 'remove'; id: string; rev: number }
  | { type: 'viewed'; head: string; path: string; on: boolean }
  /** `rev` is the whole draft's. */
  | { type: 'discard'; rev: number }
  | { type: 'dismiss'; reviews: number[] };
export type ReviewSend = { head: string; rev: number; summary: string };
/** A pull request with a draft, or with sent reviews its agent was not told of yet, as every scan carries it. No comment is in it. */
export type ReviewMark = {
  pr: number; rev: number; comments: number; locked?: boolean; problem?: string;
  waiting?: { reviews: number[]; comments: number; url: string; since: number };
};
/**
 * One thing that an agent's transcript shows: the owner's words, the agent's, a call of a tool, what that call answered, or a notice.
 * A long `text` is cut. `about` is the line that tells one call from another.
 */
export type TranscriptEntry = { key: string; at?: number } & (
  | { kind: 'owner' | 'agent' | 'note'; text: string }
  | { kind: 'call'; call: string; tool: string; about: string; text: string }
  | { kind: 'result'; call: string; failed: boolean; text: string });
/** `reset`: these replace what was shown. `earlier`: the file has more before them. `problem`: it can't be read now. */
export type TranscriptPart = { reset?: true; entries: TranscriptEntry[]; earlier?: true; problem?: string };
export type SessionAction = 'terminal' | 'stop' | 'transcript' | 'dismiss' | 'hide';
export type StartAction = 'work' | 'resume';
/** `maybe` marks a start that failed to answer and may still happen. */
export type StartResult = { message: string; maybe?: boolean };
export type ToolId = 'claude' | 'codex' | 'antigravity';
export type InstallMethod = 'native' | 'npm' | 'homebrew' | 'winget' | 'standalone' | 'unknown';
/** One line of `updates.jsonl`: one CLI in one run. */
export type UpdateRecord = {
  v: 1; at: number; trigger: 'daily' | 'manual'; tool: ToolId | 'dev-mods'; ok: boolean;
  /** Part of a run of every CLI, which the daily schedule counts from. */
  full?: boolean; before?: string; after?: string; error?: string; skipped?: string;
};
export type PluginState = 'match' | 'differs' | 'unknown';
export type ToolRow = {
  id: ToolId; name: string; state: 'on' | 'off' | 'missing'; version?: string; install?: InstallMethod;
  /** `failure` is the latest run that was not skipped, when it failed. */
  last?: UpdateRecord; failure?: UpdateRecord; retryAt?: number;
  plugins: { state: PluginState; detail?: string };
};
export type ToolsState = {
  rows: ToolRow[]; nextRun?: number; error?: string;
  /** `step` is what runs when no CLI is `current`. */
  running?: { current?: ToolId; pending: ToolId[]; step?: 'pull' | 'plugins' | 'build' };
  /** The dashboard's own checkout, which Update all pulls. The versions are commits. */
  own?: { last?: UpdateRecord };
  /** The dashboard is about to be replaced by the updated one, as soon as what it `waits` for is done. */
  restart?: { since: number; waits?: string };
};
/** One usage limit of a tool; a tool may report any number of them. */
export type LimitWindow = {
  id: string; label: string;
  /** The window's length, when the tool says. */
  minutes?: number;
  /** Percent left, 0-100. */
  remaining: number;
  resetsAt?: number; readAt: number;
  /** The reset time has passed since the reading, so `remaining` is back to 100. */
  resetSinceReading?: boolean;
};
export type ToolLimits = {
  id: ToolId; name: string;
  /** `none`: the tool reports no limits. */
  state: 'ok' | 'missing' | 'off' | 'none' | 'error';
  windows: LimitWindow[]; message?: string;
  /** Labels of the windows that the tool left out of its last answer. */
  unknown?: string[];
};
/** What a session without an issue runs on. The CLI uses its own for what is missing. */
export type SessionChoice = { model?: string; effort?: string };
export type ModelOption = { id: string; name: string; efforts: string[] };
/** What a CLI offers. After a failed read there are no options and a `problem`. */
export type HostModels = { options: ModelOption[]; problem?: string };
export type StartLimits = { fiveHourStartBelow: number; weeklyStartBelow: number };
/** What a CLI has left for Auto. `left` is missing without a recent and complete reading; `soon` are windows that count as full because they reset soon. */
export type Room = { host: SessionHost; left?: number; resetsAt?: number; soon?: LimitWindow[] };
/**
 * The CLI that Auto starts. `why`: it is the `only` one on, no limits are known (`unknown`), only its limits are `known`,
 * a `near` tie kept the owner's choice, or it has the `most` room. `low`: every CLI is almost used up, with the first to reset.
 */
export type AutoPick = {
  host: SessionHost; why: 'only' | 'unknown' | 'known' | 'near' | 'most'; rooms: Room[]; low?: { host?: SessionHost; resetsAt?: number };
};
export type LimitHold = { label: string; used: number; threshold: number; resetsAt?: number; readAt: number };
export type Tokens = { input: number; output: number };
/** `issue` is `?` for sessions that name none. */
export type IssueTokens = { issue: string; claude?: Tokens; codex?: Tokens };
export type RepoTokens = { folder: string; issues: IssueTokens[]; error?: string };
/** `tokens` covers the last 7 days, as counted at `tokensAt`. */
export type UsageState = {
  limits: ToolLimits[]; startLimits?: StartLimits; reading?: SessionHost[]; tokens: RepoTokens[]; tokensAt?: number;
};
export type InboxKind = 'agent-waiting' | 'agent-blocked' | 'agent-resume' | 'agent-stalled' | 'mockups' | 'pr-ready' | 'ci-failing' | 'update-failed' | 'conflict' | 'merge-stopped' | 'batch' | 'batch-limit' | 'agent-cache' | 'review-sent';
export type InboxAction =
  | { type: 'agents' }
  | { type: 'tools' }
  | { type: 'conflict'; folder: string; conflict: BranchConflict; issues: number[] }
  | { type: 'merge'; folder: string; number: number; head: string }
  | { type: 'repo'; folder: string }
  | { type: 'link'; url: string };
/** Something that needs the owner. The id stays the same as long as its cause does. */
export type InboxItem = {
  id: string; kind: InboxKind; title: string; since: number; action: InboxAction;
  /** A discovered repository's folder; `place` names a session's folder outside one. */
  repo?: string; place?: string; number?: number;
  /** An agent is on it, so it asks nothing of the owner yet. */
  fixing?: boolean;
};
export type Quota = { remaining: number; limit: number; reset: number };
export type Budgets = Record<string, Record<string, Quota>>;
export type ChangedFile = {
  path: string; state: 'modified' | 'added' | 'deleted' | 'untracked';
  /** Looks like a secret, so committing it needs a second confirmation. */
  secret: boolean; diff: string; truncated: boolean; binary: boolean;
};
/** The main checkout's changes. `more` counts the files left out of `files`. */
export type Changes = { head: string; ahead: number; behind: number; files: ChangedFile[]; more: number };
/** Whether the page can dictate. `missing`: the settings name a file that is not there. `unset`: they name none, and PATH has no whisper-cli. */
export type VoiceState = {
  ready: boolean; platform: string; whisper: 'found' | 'missing' | 'unset'; model: 'found' | 'missing' | 'unset';
  /** The model's file name. */
  name?: string;
  /** Why the settings could not be read. */
  error?: string;
};
export type WriteResult = { ok: boolean; message: string };
/** A branch with a merged pull request, or a stopped background session. */
export type CleanupItem = {
  id: string; action: 'remove' | 'keep'; reason?: string;
  branch?: string; pr?: { number: number; url: string }; worktree?: string;
  /** py-flow's cleanup removes it, which also pulls main. */
  issue?: boolean;
  session?: { short: string; name?: string };
};
export type CleanupPlan = { items: CleanupItem[] };
export type CleanupResult = { lines: string[] };
/** A phone that was paired. */
export type RemoteDevice = {
  id: string; name: string; added: number;
  /** Its last request. */
  used: number;
  /** It has the page open now. */
  connected: boolean;
  /** It was removed and gets nothing, but the file could not be written. */
  refused?: true;
};
/** Reaching the dashboard from a phone. Codes, links with a code and device tokens are never in here. */
export type RemoteState = {
  mode: 'off' | 'starting' | 'on' | 'problem';
  /** The page's address on the tailnet. */
  address?: string;
  /** One line that says why it is not on. */
  problem?: string;
  /** Where Tailscale asks the owner to allow HTTPS. */
  consent?: string;
  devices: RemoteDevice[];
  /** Why no phone gets in. */
  devicesError?: string;
  /** Until when the code that is open now counts. */
  pairing?: { expires: number };
};
/** A new code, for the page that asked for it only. */
export type Pairing = { link: string; code: string; expires: number };
