import type { AgentAsk, AskAnswer, BatchPlan, Budgets, Changes, CleanupPlan, CleanupResult, Dropped, DropManifest, HostModels, InboxItem, WriteResult, MergeResult, MockupImage, MockupReview, Mockups, Pairing, RemoteState, RepoSnapshot, ReviewChange, ReviewSend, ReviewState, ReviewView, Session, SessionAction, SessionChoice, SessionHost, StartAction, StartResult,
  ToolsState, TranscriptPart, UsageState, VoiceState, WorkIssue } from '../../types';
import { VOICE } from '../../voice';
import type { Planets } from '../../planets';
export type { AutoPick, BatchIssue, BatchIssueView, BatchPlan, ActivityLine, IssueTokens, LimitWindow, RepoTokens, ToolLimits, UsageState, ToolRow, ToolsState, UpdateRecord, VoiceState, Budgets, InboxItem, MergeResult,
  RepoSnapshot as Repo, Session, SessionAction, SessionGroup, SessionHost, StartAction, StartResult, WorkIssue, InboxKind, MergePr as Pr } from '../../types';
export type { AgentAsk, AgentWork, AskAnswer, AskQuestion, MockupImage, MockupReview, Mockups, TranscriptEntry, TranscriptPart } from '../../types';
export type { Pairing, RemoteDevice, RemoteState } from '../../types';
export type { HostModels, SessionChoice } from '../../types';
export type Models = Partial<Record<SessionHost, HostModels>>;
export type { ReviewChange, ReviewDraft, ReviewFile, ReviewMark, ReviewNote, ReviewSend, ReviewSide, ReviewState, ReviewView } from '../../types';
export type { ChangedFile, Changes, CleanupItem, CleanupPlan, CleanupResult, WriteResult } from '../../types';
export type CommitRequest = { head: string; files: string[]; message: string; secrets: string[] };
export type HomeView = 'list' | 'solar';
export type State = { sample: boolean; repos: RepoSnapshot[]; updated: number; error: string; homeView: HomeView; planets?: Planets; budgets?: Budgets; pauses?: Record<string, number>; sessions?: Session[]; inbox?: InboxItem[]; tools?: ToolsState; usage?: UsageState; voice?: VoiceState; remote?: RemoteState; models?: Models;
  /** Tells the page that the dashboard serves from an older or newer one. */
  page?: string };

/** `onAlive` hears of everything that arrives, a comment included. */
export async function streamStates<T = State>(
  response: Response,
  onState: (state: T) => void,
  onAlive: () => void = () => {},
) {
  if (!response.ok || !response.body) throw new Error('Could not connect to updates');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      onAlive();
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

/** On a phone: `renew` gets the token before each connection, and one that is silent for `quiet` ms is given up. */
export type Connection = { renew?: (signal: AbortSignal) => Promise<void>; quiet?: number };

/** Reads until the signal ends it, and connects again whenever the connection is lost. */
async function connected(signal: AbortSignal, { renew, quiet }: Connection, onError: (error: Error) => void,
  read: (signal: AbortSignal, alive: () => void) => Promise<void>) {
  while (!signal.aborted) {
    const stalled = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      if (!quiet) return;
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), quiet);
    };
    const either = quiet ? AbortSignal.any([signal, stalled.signal]) : signal;
    try {
      alive();
      await renew?.(either);
      await read(either, alive);
    } catch (error) {
      if (!signal.aborted) onError(error as Error);
    } finally { clearTimeout(timer); }
    if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 1500));
  }
}

const DISCONNECTED = 'Disconnected from dashboard. Reconnecting…';

export async function subscribe(
  token: () => string,
  signal: AbortSignal,
  onState: (state: State) => void,
  onError: (message: string) => void,
  connection: Connection = {},
) {
  let loaded = false;
  await connected(signal, connection, ({ message }) => onError(loaded && !message.includes('no longer paired') ? DISCONNECTED : message),
    async (either, alive) => {
      const options = { signal: either, headers: { 'X-Dashboard-Token': token() } };
      if (!loaded) {
        const response = await fetch('/api/state', options);
        if (!response.ok) throw new Error('Could not load repositories');
        onState(await response.json());
        loaded = true;
      }
      await streamStates<State>(await fetch('/api/events', options), onState, alive);
    });
}

/** Follows the end of a session's transcript. `count` says how many entries a new connection begins with. */
export async function followTranscript(token: () => string, { host, id }: Pick<Session, 'host' | 'id'>, count: () => number, signal: AbortSignal,
  onPart: (part: TranscriptPart) => void, onError: (message: string) => void, connection: Connection = {}) {
  let loaded = false;
  await connected(signal, connection, ({ message }) => onError(loaded && !message.includes('no longer paired') ? DISCONNECTED : message),
    async (either, alive) => {
      const query = new URLSearchParams({ host, id, count: String(count()) });
      const response = await fetch(`/api/transcript?${query}`, { signal: either, headers: { 'X-Dashboard-Token': token() } });
      if (response.status === 404) { loaded = false; throw new Error('This session has no transcript to show.'); }
      if (!response.ok) throw new Error('Could not open the transcript');
      await streamStates<TranscriptPart>(response, part => { loaded = true; onPart(part); }, alive);
    });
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

/** The dropped files that a request names are no longer there. `share` says which ones. */
export class GoneError extends Error {
  readonly share?: string;
  constructor(message: string, share?: string) { super(message); this.share = share; }
}

/** What the page showed is no longer how it is, so nothing was done. */
export class OutdatedError extends Error {}
/** Nothing started, as a dismissed agent may still work there. The owner can start one anyway. */
export class DismissedError extends Error {}

/** Posts an action; a refusal carries the server's own message, unless `accept` takes its answer. */
async function post<T>(token: string, path: string, body: object, fallback: string,
  accept: (data: Partial<T>) => boolean = () => false): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return answerOf(response, fallback, accept);
}

async function answerOf<T>(response: Response, fallback: string, accept: (data: Partial<T>) => boolean = () => false): Promise<T> {
  const data = await response.json().catch(() => undefined);
  if (data?.gone) throw new GoneError(data.message ?? fallback, data.share);
  if (!data || (!response.ok && !accept(data))) throw new (data?.outdated ? OutdatedError : data?.dismissed ? DismissedError : Error)(data?.message ?? fallback);
  return data as T;
}

/** Copies dropped files to the dashboard: one line that lists them, then their bytes in the same order. */
export const shareFiles = async (token: string, manifest: DropManifest, files: File[]) =>
  answerOf<Dropped>(await fetch('/api/share', { method: 'POST', body: new Blob([`${JSON.stringify(manifest)}\n`, ...files]),
    headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/x-dev-mods-share' } }), 'Could not copy the files');

/** What was said in a recording. */
export const transcribe = async (token: string, wav: Blob, signal: AbortSignal) =>
  answerOf<{ text: string }>(await fetch('/api/transcribe', { method: 'POST', body: wav, signal,
    headers: { 'X-Dashboard-Token': token, 'Content-Type': VOICE } }).catch((error: Error) => {
    throw error instanceof TypeError ? new Error('The dashboard could not be reached') : error;
  }), 'Could not write the recording down').then(data => data.text);

export const unshare = (token: string, share: string, item: number) =>
  post<object>(token, '/api/share-remove', { share, item }, 'Could not remove the copy');

export const merge = (token: string, folder: string, number: number, head: string, untested?: true) =>
  post<MergeResult>(token, '/api/merge', { folder, number, head, untested }, `Could not merge #${number}`);

/** Starts a run for the pull requests as this page shows them. */
export const mergeReady = (token: string, folder: string, prs: { number: number; head: string }[]) =>
  post<{ message: string }>(token, '/api/merge-ready', { folder, prs }, 'Could not start Merge ready').then(data => data.message);

export const stopMergeReady = (token: string, folder: string) =>
  post<{ message: string }>(token, '/api/merge-ready', { folder, stop: true }, 'Could not stop Merge ready').then(data => data.message);

/** Why a batch can't start. */
export type BatchRefusal = { message: string };

/** The order of these issues. Nothing starts. */
export const batchPlan = (token: string, folder: string, numbers: number[], host: SessionHost) =>
  post<BatchPlan | BatchRefusal>(token, '/api/batch', { folder, numbers, host, preview: true }, 'Could not order the issues',
    data => 'message' in data);

export const startBatch = (token: string, folder: string, numbers: number[], host: SessionHost, auto?: true) =>
  post<{ message: string }>(token, '/api/batch', { folder, numbers, host, auto }, 'Could not start the batch').then(data => data.message);

export const resolveBatch = (token: string, folder: string, request: import('../../types').BatchResolution) =>
  post<{ message: string }>(token, '/api/batch', { folder, ...request }, 'Could not update the batch').then(data => data.message);

/** A new code to pair a phone with. */
export const pairPhone = (token: string) => post<Pairing>(token, '/api/pairing', {}, 'Could not make a code');

export const removePhone = (token: string, id: string) => post<object>(token, '/api/device-remove', { id }, 'Could not remove the phone');

export const search = (token: string, folder: string, query: string) =>
  post<{ issues: WorkIssue[] }>(token, '/api/search', { folder, query }, 'Could not search issues')
    .then(data => data.issues);

/** Starts an update of one CLI, or of every one. */
export const update = (token: string, tool?: string) =>
  post<{ message: string }>(token, '/api/update', { tool }, 'Could not start the update')
    .then(data => data.message);

export type StartRequest = { folder: string; number: number; action: StartAction; host: SessionHost; context?: string; share?: string; dismissed?: true };

export const startAgent = (token: string, request: StartRequest) =>
  post<StartResult>(token, '/api/start', request, `Could not start #${request.number}`);

/** A session without an issue. The server passes the prompt on as it is. */
export type SessionStart = { folder: string; host: SessionHost; prompt: string; share?: string } & SessionChoice;

export const startSession = (token: string, request: SessionStart) =>
  post<StartResult>(token, '/api/session-start', request, 'Could not start the session');

export const actOn = (token: string, session: Session, action: SessionAction) =>
  post<{ message: string }>(token, '/api/agent', { host: session.host, id: session.id, action, at: session.at }, 'Could not reach that agent')
    .then(data => data.message);

/** Hides an Inbox item. Only a cache warning can be dismissed. */
export const dismissItem = (token: string, id: string) =>
  post<{ message: string }>(token, '/api/inbox-dismiss', { id }, 'Could not dismiss the warning').then(data => data.message);

/** Hides ended sessions. Nothing is deleted. */
export const clearSessions = (token: string, sessions: Session[]) =>
  post<{ message: string }>(token, '/api/sessions-clear', { sessions: sessions.map(({ host, id }) => ({ host, id })) }, 'Could not clear the sessions').then(data => data.message);

export const answerAgent = (token: string, { host, id }: Session, ask: AgentAsk, answer: AskAnswer) =>
  post<{ message: string }>(token, '/api/answer', { host, id, ask: ask.id, ...answer }, 'Could not send the answer').then(data => data.message);

export const replyTo = (token: string, { host, id, at }: Session, text: string, ends?: true, share?: string) =>
  post<{ message: string }>(token, '/api/reply', { host, id, at, text, ends, share }, 'Could not send the message').then(data => data.message);

export const mockups = (token: string, folder: string, number: number) =>
  post<Mockups>(token, '/api/mockups', { folder, number }, 'Could not read the mockups');

export const mockupImage = (token: string, folder: string, number: number, comment: number, index: number) =>
  post<MockupImage>(token, '/api/mockup-image', { folder, number, comment, index }, 'Could not load this image');

/** `outdated` says that newer mockups were posted, and that nothing was sent. */
export type MockupResult = WriteResult & { outdated?: boolean };
export const reviewMockups = (token: string, folder: string, number: number, review: MockupReview) =>
  post<MockupResult>(token, '/api/mockup-review', { folder, number, ...review }, 'Could not send the decision', data => data.outdated === true);

export const openReview = (token: string, folder: string, number: number) =>
  post<ReviewView>(token, '/api/review', { folder, number }, 'Could not read the diff');

/** Changes the draft, and answers with it as it is then. */
export const changeReview = (token: string, folder: string, number: number, change: ReviewChange) =>
  post<ReviewState>(token, '/api/review-draft', { folder, number, change }, 'Could not change the draft');

export const sendReview = (token: string, folder: string, number: number, review: ReviewSend) =>
  post<WriteResult>(token, '/api/review-send', { folder, number, ...review }, 'Could not send the review');

export const resumeReview = (token: string, folder: string, number: number, host: SessionHost) =>
  post<{ message: string }>(token, '/api/review-resume', { folder, number, host }, 'Could not resume the agent').then(data => data.message);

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
