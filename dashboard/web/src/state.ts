import type { BatchPlan, Budgets, Changes, CleanupPlan, CleanupResult, InboxItem, WriteResult, MergeResult, RepoSnapshot, Session, SessionAction, SessionHost, StartAction, StartResult,
  ToolsState, UsageState, WorkIssue } from '../../types';
import type { Planets } from '../../planets';
export type { BatchIssue, BatchIssueView, BatchPlan, ActivityLine, IssueTokens, LimitWindow, RepoTokens, ToolLimits, UsageState, ToolRow, ToolsState, Budgets, InboxItem, MergeResult,
  RepoSnapshot as Repo, Session, SessionAction, SessionGroup, SessionHost, StartAction, StartChoice, StartResult, WorkIssue } from '../../types';
export type { ChangedFile, Changes, CleanupItem, CleanupPlan, CleanupResult, WriteResult } from '../../types';
export type CommitRequest = { head: string; files: string[]; message: string; secrets: string[] };
export type HomeView = 'list' | 'solar';
export type State = { sample: boolean; repos: RepoSnapshot[]; updated: number; error: string; homeView: HomeView; planets?: Planets; budgets?: Budgets; pauses?: Record<string, number>; sessions?: Session[]; inbox?: InboxItem[]; tools?: ToolsState; usage?: UsageState };

export async function streamStates(
  response: Response,
  onState: (state: State) => void,
) {
  if (!response.ok || !response.body) throw new Error('Could not connect to updates');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let end: number;
      while ((end = pending.indexOf('\n\n')) >= 0) {
        const event = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (event.startsWith('data: ')) onState(JSON.parse(event.slice(6)));
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function subscribe(
  token: string,
  signal: AbortSignal,
  onState: (state: State) => void,
  onError: (message: string) => void,
) {
  const options = { signal, headers: { 'X-Dashboard-Token': token } };
  let loaded = false;
  while (!signal.aborted) {
    try {
      if (!loaded) {
        const response = await fetch('/api/state', options);
        if (!response.ok) throw new Error('Could not load repositories');
        onState(await response.json());
        loaded = true;
      }
      await streamStates(await fetch('/api/events', options), onState);
    } catch (error) {
      if (!signal.aborted) onError(loaded ? 'Disconnected from dashboard. Reconnecting…' : (error as Error).message);
    }
    if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 1500));
  }
}

export async function setHomeView(token: string, view: HomeView) {
  const response = await fetch('/api/home-view', {
    method: 'POST',
    headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ view }),
  });
  if (!response.ok) throw new Error('Could not save the home view');
}

export async function setPlanet(token: string, folder: string, style: string) {
  const response = await fetch('/api/planet', {
    method: 'POST',
    headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder, style }),
  });
  if (!response.ok) throw new Error('Could not save the planet');
}

/** Posts an action; a refusal carries the server's own message, unless `accept` takes its answer. */
async function post<T>(token: string, path: string, body: object, fallback: string,
  accept: (data: Partial<T>) => boolean = () => false): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => undefined);
  if (!data || (!response.ok && !accept(data))) throw new Error(data?.message ?? fallback);
  return data as T;
}

export const merge = (token: string, folder: string, number: number, head: string) =>
  post<MergeResult>(token, '/api/merge', { folder, number, head }, `Could not merge #${number}`);

/** Starts a run for the pull requests as this page shows them. */
export const mergeReady = (token: string, folder: string, prs: { number: number; head: string }[]) =>
  post<{ message: string }>(token, '/api/merge-ready', { folder, prs }, 'Could not start Merge ready').then(data => data.message);

export const stopMergeReady = (token: string, folder: string) =>
  post<{ message: string }>(token, '/api/merge-ready', { folder, stop: true }, 'Could not stop Merge ready').then(data => data.message);

/** Why a batch can't start. Picking the issues in `add` too would lift it. */
export type BatchRefusal = { message: string; add?: number[] };

/** The order of these issues. Nothing starts. */
export const batchPlan = (token: string, folder: string, numbers: number[], host: SessionHost) =>
  post<BatchPlan | BatchRefusal>(token, '/api/batch', { folder, numbers, host, preview: true }, 'Could not order the issues',
    data => 'message' in data);

export const startBatch = (token: string, folder: string, numbers: number[], host: SessionHost) =>
  post<{ message: string }>(token, '/api/batch', { folder, numbers, host }, 'Could not start the batch').then(data => data.message);

export const stopBatch = (token: string, folder: string) =>
  post<{ message: string }>(token, '/api/batch', { folder, stop: true }, 'Could not stop the batch').then(data => data.message);

export const search = (token: string, folder: string, query: string) =>
  post<{ issues: WorkIssue[] }>(token, '/api/search', { folder, query }, 'Could not search issues')
    .then(data => data.issues);

/** Starts an update of one CLI, or of every one. */
export const update = (token: string, tool?: string) =>
  post<{ message: string }>(token, '/api/update', { tool }, 'Could not start the update')
    .then(data => data.message);

export type StartRequest = { folder: string; number: number; action: StartAction; host: SessionHost; context?: string }
  & Partial<{ key: string; choice: number }>;

/** Starts an agent. An answer with `choices` started nothing: it needs a model first. */
export const startAgent = (token: string, request: StartRequest) =>
  post<StartResult>(token, '/api/start', request, `Could not start #${request.number}`, data => Boolean(data.choices));

export const actOn = (token: string, session: Session, action: SessionAction) =>
  post<{ message: string }>(token, '/api/agent', { host: session.host, id: session.id, action }, 'Could not reach that agent')
    .then(data => data.message);

export const changes = (token: string, folder: string) =>
  post<Changes>(token, '/api/changes', { folder }, 'Could not read the changes');

export const commit = (token: string, folder: string, request: CommitRequest) =>
  post<WriteResult>(token, '/api/commit', { folder, ...request }, 'Could not commit');

export const push = (token: string, folder: string, head: string) =>
  post<WriteResult>(token, '/api/push', { folder, head }, 'Could not push');

export const cleanupPlan = (token: string, folder: string) =>
  post<CleanupPlan>(token, '/api/cleanup', { folder }, 'Could not look for leftovers');

export const cleanupRun = (token: string, folder: string, ids: string[]) =>
  post<CleanupResult>(token, '/api/cleanup', { folder, ids }, 'Could not clean up');
