import type { Budgets, InboxItem, MergeResult, RepoSnapshot, Session, ToolsState, UsageState, WorkIssue } from '../../types';
export type { IssueTokens, LimitWindow, RepoTokens, ToolLimits, UsageState, ToolRow, ToolsState, Budgets, InboxItem, MergeResult, RepoSnapshot as Repo, Session, SessionGroup, WorkIssue } from '../../types';
export type HomeView = 'list' | 'solar';
export type State = { sample: boolean; repos: RepoSnapshot[]; updated: number; error: string; homeView: HomeView; budgets?: Budgets; sessions?: Session[]; inbox?: InboxItem[]; tools?: ToolsState; usage?: UsageState };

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

/** Posts an action; a refusal carries the server's own message. */
async function post<T>(token: string, path: string, body: object, fallback: string): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => undefined);
  if (!response.ok || !data) throw new Error(data?.message ?? fallback);
  return data as T;
}

export const merge = (token: string, folder: string, number: number, head: string) =>
  post<MergeResult>(token, '/api/merge', { folder, number, head }, `Could not merge #${number}`);

export const search = (token: string, folder: string, query: string) =>
  post<{ issues: WorkIssue[] }>(token, '/api/search', { folder, query }, 'Could not search issues')
    .then(data => data.issues);

/** Starts an update of one CLI, or of every one. */
export const update = (token: string, tool?: string) =>
  post<{ message: string }>(token, '/api/update', { tool }, 'Could not start the update')
    .then(data => data.message);
