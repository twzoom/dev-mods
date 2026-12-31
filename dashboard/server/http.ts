import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { Repo } from './repos.ts';
import type { AgentRequests } from './starts.ts';
import type { AskAnswer, BatchPlan, BatchResolution, Budgets, Changes, CleanupPlan, CleanupResult, HostModels, InboxItem, MergeResult, MockupImage, MockupReview, Mockups, RepoSnapshot, ReviewChange, Session, SessionAction,
  SessionHost, RemoteState, StartAction, ToolsState, TranscriptPart, UsageState, VoiceState, WorkIssue, WriteResult } from '../types.ts';
import { Refused, say, type CommitRequest } from './git.ts';
import { clearable } from '../ended.ts';
import { Dismissed, hiddenItem, requestItem, sessionItem } from './dismissed.ts';
import { inboxItems } from './inbox.ts';
import { Outdated } from './mockups.ts';
import type { Reviews } from './reviews.ts';
import type { Queued } from './mergeReady.ts';
import { readyPrs } from '../queue.ts';
import { mergeStatus } from '../../plugins/gh-status/hooks/gh.ts';
import type { TranscriptRequests } from './transcript.ts';
import { homeViews, type HomeView } from './settings.ts';
import { Gone, Malformed, SHARE, type ShareRequests } from './shares.ts';
import { isChoice } from './models.ts';
import { NoRecording, TooLong, Untold, type VoiceRequests } from './voice.ts';
import { forwarded, type Listener, type Remote, type RemoteRequests } from './remote.ts';
import { VOICE } from '../voice.ts';
import { WORDS } from '../words.ts';
import { isStyle, pickPlanet, type Planets } from '../planets.ts';

type Snapshot = { repos: RepoSnapshot[]; budgets?: Budgets; pauses?: Record<string, number>; sessions?: Session[]; tools?: ToolsState; usage?: UsageState; voice?: VoiceState;
  models?: Partial<Record<SessionHost, HostModels>> };
export type State = Snapshot & { inbox: InboxItem[]; sample: boolean; updated: number; error: string; homeView: HomeView; planets: Planets; remote?: RemoteState; page?: string };
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

export type BatchRequest = { numbers: number[]; host: SessionHost; auto?: true; preview: boolean } | BatchResolution;

export type Actions = {
  /** `untested`: the owner confirmed to merge the commit without the newest default branch. */
  merge: (repo: RepoSnapshot, number: number, head: string, untested?: true) => Promise<MergeResult>;
  /** Starts a run for these pull requests; without them it stops the one under way. */
  mergeReady: (repo: RepoSnapshot, prs?: Queued[]) => Promise<{ message: string }>;
  /** Orders these issues, and starts them unless it is a preview; without them it stops the batch. */
  batch: (repo: RepoSnapshot, request?: BatchRequest) => Promise<BatchPlan | { message: string }>;
  search: (repo: RepoSnapshot, query: string) => Promise<WorkIssue[]>;
  changes: (repo: RepoSnapshot) => Promise<Changes>;
  commit: (repo: RepoSnapshot, request: CommitRequest) => Promise<WriteResult>;
  push: (repo: RepoSnapshot, request: { head: string }) => Promise<WriteResult>;
  cleanupPlan: (repo: RepoSnapshot) => Promise<CleanupPlan>;
  cleanupRun: (repo: RepoSnapshot, ids: string[]) => Promise<CleanupResult>;
  mockups: (repo: RepoSnapshot, number: number) => Promise<Mockups>;
  mockupImage: (repo: RepoSnapshot, number: number, comment: number, index: number) => Promise<MockupImage>;
  reviewMockups: (repo: RepoSnapshot, number: number, request: MockupReview) => Promise<WriteResult>;
};

export type ReviewRequests = Pick<Reviews, 'open' | 'change' | 'send' | 'resume'>;

const hosts: SessionHost[] = ['claude', 'codex'];
const startActions: StartAction[] = ['work', 'resume'];
const sessionActions: SessionAction[] = ['terminal', 'stop', 'transcript', 'dismiss', 'hide'];
/** One line that becomes part of a prompt. */
const CONTEXT = /^[^\p{Cc}\u2028\u2029]{1,300}$/u;

/** How many entries of a transcript a page can ask for, and how often an open one says that it is still there. */
const ENTRIES = 2000;
const PULSE = 20_000;

/** What the owner writes to an agent. */
const words = (value: unknown, limit = WORDS): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= limit && !value.includes('\0');
const whole = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

const isShare = (value: unknown): value is string => typeof value === 'string' && SHARE.test(value);

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');

const isPath = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= 4096 && !value.includes('\0');
const isCommit = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,64}$/.test(value);

/** One change of a review's draft; anything else is undefined. */
function changeOf(value: unknown): ReviewChange | undefined {
  const { type, id, rev, body, head, path, side, line, on, reviews } = (value ?? {}) as Record<string, unknown>;
  if (type === 'add' && isCommit(head) && isPath(path) && (side === 'LEFT' || side === 'RIGHT') && whole(line) && words(body)) return { type, head, path, side, line, body };
  if (type === 'edit' && typeof id === 'string' && whole(rev) && words(body)) return { type, id, rev, body };
  if (type === 'remove' && typeof id === 'string' && whole(rev)) return { type, id, rev };
  if (type === 'viewed' && isCommit(head) && isPath(path) && typeof on === 'boolean') return { type, head, path, on };
  if (type === 'discard' && whole(rev)) return { type, rev };
  if (type === 'dismiss' && Array.isArray(reviews) && reviews.length > 0 && reviews.length <= 100 && reviews.every(whole)) return { type, reviews };
}

/** A small JSON object from the page; anything else is undefined. */
export async function readJson(request: IncomingMessage, limit = 1024): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    // Read to the end even when too long, so the client still gets the answer.
    for await (const chunk of request) {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    }
    if (size <= limit && request.headers['content-type'] === 'application/json') {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? undefined;
    }
  } catch { /* A broken body is a bad request. */ }
}

export function answer(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

/** A screen address of this page, never another origin. */
const SCREEN = /^\/(?!\/)[\w.~/?=&%-]{0,199}$/;

export async function serve(options: {
  port: number; fixed?: boolean; preview?: boolean; web: string;
  /** From the dashboard before this one, whose open pages have it. */
  token?: string;
  /** Tells the build of the page from another one, so that an open page knows when it is old. */
  page?: string;
  sample: boolean; repos: () => Promise<Repo[]>; scanInterval?: number;
  snapshot?: (repos: Repo[]) => Promise<Snapshot>;
  homeView?: HomeView; setHomeView?: (view: HomeView) => Promise<void>;
  /** Without `setPlanet` the choice stays in memory. */
  planets?: Planets; setPlanet?: (folder: string, style: string) => Promise<Planets>;
  actions?: Actions;
  update?: (tool?: string) => Promise<{ status: number; message: string }>;
  agents?: AgentRequests;
  /** Without it a dismissal stays in memory. */
  dismissed?: Dismissed;
  shares?: ShareRequests;
  reviews?: ReviewRequests;
  /** `followInterval`: how often an open transcript is looked at. */
  transcripts?: TranscriptRequests; followInterval?: number;
  voice?: VoiceRequests;
  /** Phone access. Only `Remote` itself opens the second listener; a sample shows made-up phones. */
  remote?: RemoteRequests & Partial<Pick<Remote, 'attach' | 'admit'>>;
}) {
  const token = options.token ?? randomBytes(32).toString('hex');
  const dismissed = options.dismissed ?? new Dismissed();
  const readSnapshot = async (): Promise<Snapshot & { inbox: InboxItem[] }> => {
    const repos = await options.repos();
    const snapshot = options.snapshot ? await options.snapshot(repos) : { repos };
    // A hidden session asks for nothing on the page, while the server still knows that it is there.
    return { ...snapshot, inbox: inboxItems({ ...snapshot, sessions: snapshot.sessions?.filter(session => !session.hidden) }) };
  };
  let state: State = {
    sample: options.sample, ...await readSnapshot(), updated: Date.now(), error: '',
    homeView: options.homeView ?? 'list', planets: options.planets ?? {}, page: options.page,
  };
  const clients = new Set<ServerResponse>();
  /** A new turn or another end is later than the dismissal, so the session is back. */
  const cleared = (session: Session) => clearable(session) && dismissed.since(sessionItem(session), session.at);
  const shown = (): State => ({ ...state, inbox: state.inbox.filter(item => !dismissed.has(item.id)),
    sessions: state.sessions?.filter(session => !session.hidden && !cleared(session)),
    ...options.remote && { remote: options.remote.state() } });
  const behind = new Set<ServerResponse>();
  const send = (response: ServerResponse) => {
    // A phone without a signal reads nothing. It gets the newest state later instead of all it missed.
    if (response.writableNeedDrain) {
      if (behind.has(response)) return;
      behind.add(response);
      response.once('drain', () => { behind.delete(response); if (clients.has(response)) send(response); });
      return;
    }
    response.write(`data: ${JSON.stringify(shown())}\n\n`);
  };
  const broadcast = () => { for (const client of clients) send(client); };
  let saving: Promise<unknown> = Promise.resolve();
  /** One save at a time: each rewrites the whole settings file. */
  async function save(response: ServerResponse, change: () => Promise<Partial<State>>) {
    const saved = saving.then(async () => {
      state = { ...state, ...await change() };
      broadcast();
    });
    saving = saved.catch(() => {});
    try { await saved; }
    catch (error) {
      console.error('Dashboard settings:', (error as Error).message);
      response.writeHead(500).end(); return;
    }
    response.writeHead(204).end();
  }
  async function saveHomeView(request: IncomingMessage, response: ServerResponse) {
    const view = (await readJson(request))?.view;
    const chosen = homeViews.find(item => item === view);
    if (!chosen) { response.writeHead(400).end(); return; }
    await save(response, async () => {
      await options.setHomeView?.(chosen);
      return { homeView: chosen };
    });
  }
  async function savePlanet(request: IncomingMessage, response: ServerResponse) {
    const { folder, style } = await readJson(request) ?? {};
    if (typeof folder !== 'string' || typeof style !== 'string' || !isStyle(style)
      || !state.repos.some(repo => repo.folder === folder)) {
      response.writeHead(400).end(); return;
    }
    await save(response, async () => ({
      planets: options.setPlanet ? await options.setPlanet(folder, style) : pickPlanet(state.planets, folder, style),
    }));
  }
  const merging = new Set<string>();
  async function merge(request: IncomingMessage, response: ServerResponse) {
    const body = await readJson(request);
    const { folder, number, head, untested } = body ?? {};
    if (typeof folder !== 'string' || !Number.isSafeInteger(number) || typeof head !== 'string'
      || (untested !== undefined && untested !== true)) {
      response.writeHead(400).end(); return;
    }
    const repo = state.repos.find(item => item.folder === folder);
    const pr = repo?.prs?.find(item => item.number === number);
    if (!repo || !pr || !options.actions) { response.writeHead(404).end(); return; }
    const status = mergeStatus(pr);
    if (status.state === 'blocked') {
      answer(response, 409, { message: `#${pr.number} is blocked: ${status.reasons.join(', ')}` }); return;
    }
    if (head !== pr.head) {
      answer(response, 409, { message: `#${pr.number} changed since this page showed it. Check it and merge again.` }); return;
    }
    const key = `${repo.folder}#${pr.number}`;
    if (merging.has(key)) { answer(response, 409, { message: `#${pr.number} is already being merged` }); return; }
    merging.add(key);
    try { answer(response, 200, await options.actions.merge(repo, pr.number, head, untested)); }
    catch (error) {
      if (error instanceof Refused) { answer(response, 409, { message: error.message }); return; }
      console.error('Dashboard merge:', (error as Error).message);
      answer(response, 502, { message: `Merge of #${pr.number} failed` });
    } finally { merging.delete(key); }
  }
  async function mergeReady(request: IncomingMessage, response: ServerResponse) {
    const { folder, prs, stop } = await readJson(request, 16 * 1024) ?? {};
    const asked = Array.isArray(prs) && prs.length > 0 && prs.length <= 50
      && prs.every(pr => Number.isSafeInteger(pr?.number) && typeof pr.head === 'string') ? prs as { number: number; head: string }[] : undefined;
    if (typeof folder !== 'string' || (stop === true ? prs !== undefined : stop !== undefined || !asked)) {
      response.writeHead(400).end(); return;
    }
    await repository(response, folder, false, async (repo, actions) => {
      const ready = readyPrs(repo);
      const queue = asked?.map(({ number, head }) => {
        const pr = ready.find(item => item.number === number);
        if (pr?.head !== head) throw new Refused(`#${number} changed since this page showed it. Check it and try again.`);
        return pr;
      });
      return actions.mergeReady(repo, queue && [...new Set(queue)]);
    });
  }
  async function batch(request: IncomingMessage, response: ServerResponse) {
    const { folder, numbers, preview, stop, defer, id, affected, ...body } = await readJson(request, 4 * 1024) ?? {};
    if (defer !== undefined || id !== undefined || affected !== undefined) {
      const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
      const action = stop === true && defer === undefined ? { stop: true as const }
        : stop === undefined && positive(defer) && Array.isArray(affected) && defer === affected[0] ? { defer } : undefined;
      if (!action || typeof folder !== 'string' || typeof id !== 'string' || !id || numbers !== undefined
        || preview !== undefined || body.host !== undefined || body.auto !== undefined || !Array.isArray(affected) || !affected.length || affected.length > 50
        || new Set(affected).size !== affected.length || !affected.every(positive)) {
        response.writeHead(400).end(); return;
      }
      await repository(response, folder, false, (repo, actions) => actions.batch(repo, { ...action, id, affected }));
      return;
    }
    const host = hosts.find(item => item === body.host);
    const asked = Array.isArray(numbers) && numbers.length > 0 && numbers.length <= 50 && new Set(numbers).size === numbers.length
      && numbers.every(number => Number.isSafeInteger(number) && number > 0) && host && (preview === undefined || preview === true)
      && (body.auto === undefined || body.auto === true)
      ? { numbers: numbers as number[], host, ...body.auto === true && { auto: true as const }, preview: preview === true } : undefined;
    if (typeof folder !== 'string' || (stop === true ? numbers !== undefined || preview !== undefined || body.auto !== undefined : stop !== undefined || !asked)) {
      response.writeHead(400).end(); return;
    }
    await repository(response, folder, false, (repo, actions) => actions.batch(repo, asked));
  }
  /** Repositories with a commit, push or clean up under way. */
  const writing = new Set<string>();
  /** A git request on one repository; what forbids it is answered with its reason. */
  async function repository(response: ServerResponse, folder: unknown, writes: boolean,
    run: (repo: RepoSnapshot, actions: Actions) => Promise<object>) {
    const repo = state.repos.find(item => item.folder === folder);
    if (!repo || !options.actions) { response.writeHead(404).end(); return; }
    if (writes && writing.has(repo.folder)) { answer(response, 409, { message: `${repo.folder} is busy` }); return; }
    if (writes) writing.add(repo.folder);
    try { answer(response, 200, await run(repo, options.actions)); }
    catch (error) {
      if (error instanceof Refused) {
        answer(response, 409, { message: error.message, ...error instanceof Outdated && { outdated: true } }); return;
      }
      console.error('Dashboard git:', (error as Error).message);
      answer(response, 502, { message: say((error as Error).message) || 'That did not work' });
    } finally { if (writes) writing.delete(repo.folder); }
  }
  async function changes(request: IncomingMessage, response: ServerResponse) {
    const folder = (await readJson(request))?.folder;
    if (typeof folder !== 'string') { response.writeHead(400).end(); return; }
    await repository(response, folder, false, (repo, actions) => actions.changes(repo));
  }
  async function commit(request: IncomingMessage, response: ServerResponse) {
    const { folder, head, files, message, secrets } = await readJson(request, 64 * 1024) ?? {};
    if (typeof folder !== 'string' || typeof head !== 'string' || !strings(files) || typeof message !== 'string'
      || !strings(secrets)) { response.writeHead(400).end(); return; }
    await repository(response, folder, true, (repo, actions) => actions.commit(repo, { head, files, message, secrets }));
  }
  async function push(request: IncomingMessage, response: ServerResponse) {
    const { folder, head } = await readJson(request) ?? {};
    if (typeof folder !== 'string' || typeof head !== 'string') { response.writeHead(400).end(); return; }
    await repository(response, folder, true, (repo, actions) => actions.push(repo, { head }));
  }
  /** Without `ids` this lists; with them it removes those. */
  async function cleanup(request: IncomingMessage, response: ServerResponse) {
    const { folder, ids } = await readJson(request, 64 * 1024) ?? {};
    if (typeof folder !== 'string' || (ids !== undefined && !(strings(ids) && ids.length))) {
      response.writeHead(400).end(); return;
    }
    await repository(response, folder, ids !== undefined, (repo, actions) =>
      ids ? actions.cleanupRun(repo, ids) : actions.cleanupPlan(repo));
  }
  async function search(request: IncomingMessage, response: ServerResponse) {
    const body = await readJson(request);
    const query = typeof body?.query === 'string' ? body.query.trim() : '';
    if (typeof body?.folder !== 'string' || !query || query.length > 256) { response.writeHead(400).end(); return; }
    const repo = state.repos.find(item => item.folder === body.folder);
    if (!repo || !options.actions) { response.writeHead(404).end(); return; }
    try { answer(response, 200, { issues: await options.actions.search(repo, query) }); }
    catch (error) {
      console.error('Dashboard search:', (error as Error).message);
      answer(response, 502, { message: 'GitHub search failed' });
    }
  }
  async function update(request: IncomingMessage, response: ServerResponse) {
    const body = await readJson(request);
    const tool = body?.tool;
    if (!body || (tool !== undefined && typeof tool !== 'string') || !options.update) {
      response.writeHead(400).end(); return;
    }
    try {
      const result = await options.update(tool);
      answer(response, result.status, { message: result.message });
    } catch (error) {
      console.error('Dashboard update:', (error as Error).message);
      answer(response, 500, { message: 'The update did not start' });
    }
  }
  async function start(request: IncomingMessage, response: ServerResponse) {
    const { folder, number, context, share: files, dismissed: anyway, ...body } = await readJson(request) ?? {};
    const action = startActions.find(item => item === body.action);
    const host = hosts.find(item => item === body.host);
    if (typeof folder !== 'string' || !Number.isSafeInteger(number) || !action || !host
      || (context !== undefined && !(typeof context === 'string' && CONTEXT.test(context)))
      || (files !== undefined && (!isShare(files) || context !== undefined)) || !yes(anyway)) {
      response.writeHead(400).end(); return;
    }
    const repo = state.repos.find(item => item.folder === folder);
    const issue = repo?.issues?.find(item => item.number === number);
    if (!repo || !issue || !options.agents) { response.writeHead(404).end(); return; }
    // A Codex session from elsewhere never reports its end, so it can't hold up a start.
    const there = state.sessions?.filter(session => session.repo === folder && session.issue === number && !session.limited
      && session.state !== 'ended') ?? [];
    if (there.some(session => !session.hidden)) {
      answer(response, 409, { message: `An agent already works on #${number}. Open it in the Agents tab.` }); return;
    }
    // Its row is off the page, so only the owner can tell whether it still matters.
    if (there.length && !anyway) {
      answer(response, 409, { message: `A dismissed agent may still work on #${number}`, dismissed: true }); return;
    }
    const reply = await options.agents.start({ repo, issue, action, host,
      context: context as string | undefined, ...files !== undefined && { share: files as string } });
    answer(response, reply.status, reply.body);
  }
  /** The prompt goes on exactly as it was typed. */
  async function startSession(request: IncomingMessage, response: ServerResponse) {
    const { folder, prompt = '', share: files, model, effort, ...body } = await readJson(request, 64 * 1024) ?? {};
    const choice = { ...model !== undefined && { model }, ...effort !== undefined && { effort } };
    const host = hosts.find(item => item === body.host);
    const typed = typeof prompt === 'string' && prompt.trim() === '' ? '' : prompt;
    if (typeof folder !== 'string' || !host || !(typed === '' || words(typed)) || (files !== undefined && !isShare(files)) || !isChoice(choice)) {
      response.writeHead(400).end(); return;
    }
    const repo = state.repos.find(item => item.folder === folder);
    if (!repo || !options.agents) { response.writeHead(404).end(); return; }
    const reply = await options.agents.startSession({ repo, host, prompt: typed, ...choice, ...files !== undefined && { share: files } });
    answer(response, reply.status, reply.body);
    void scan();
  }
  async function act(request: IncomingMessage, response: ServerResponse) {
    const { id, ...body } = await readJson(request) ?? {};
    const host = hosts.find(item => item === body.host);
    const action = sessionActions.find(item => item === body.action);
    if (typeof id !== 'string' || !host || !action) { response.writeHead(400).end(); return; }
    // A Claude request and a hidden row are only the dashboard's to forget: nothing reaches the agent.
    if (action === 'hide' || action === 'dismiss') {
      if (!whole(body.at)) { response.writeHead(400).end(); return; }
      if (action === 'hide' || host === 'claude') { await forget(response, host, id, action, body.at); return; }
      // As for those: nothing newer than what the page shows is dismissed.
      if (state.sessions?.find(session => session.host === host && session.id === id)?.at !== body.at) {
        answer(response, 409, { message: 'That agent went on. Look at it again.' }); return;
      }
    }
    if (!options.agents) { response.writeHead(404).end(); return; }
    const reply = await options.agents.act(host, id, action);
    answer(response, reply.status, reply.body);
  }
  /**
   * The next scan shows a dismissed session as one that asks for nothing, and a hidden one not at all, until something newer
   * happens in it. `at` is the session's time as the page shows it, so that nothing newer goes unseen.
   */
  async function forget(response: ServerResponse, host: SessionHost, id: string, action: 'hide' | 'dismiss', at: number) {
    const found = state.sessions?.find(session => session.host === host && session.id === id && session.actions?.includes(action));
    if (found?.at !== at) { answer(response, 409, { message: 'That agent went on. Look at it again.' }); return; }
    try { await dismissed.add(action === 'hide' ? hiddenItem(found) : requestItem(id)); }
    catch (error) {
      console.error('Dashboard dismissed items:', (error as Error).message);
      answer(response, 500, { message: 'That could not be dismissed' }); return;
    }
    answer(response, 200, { message: action === 'hide' ? 'Dismissed the agent' : 'Dismissed the request' });
    void scan();
  }
  /** Hides ended sessions until something happens in them again. One that went on since the page was drawn stays. */
  async function clearSessions(request: IncomingMessage, response: ServerResponse) {
    const listed = (await readJson(request, 64 * 1024))?.sessions;
    if (!Array.isArray(listed) || !listed.length || !listed.every(item => hosts.includes(item?.host) && typeof item.id === 'string')) {
      response.writeHead(400).end(); return;
    }
    const wanted = new Set(listed.map(sessionItem));
    const found = (state.sessions ?? []).filter(session => wanted.has(sessionItem(session)) && clearable(session) && !cleared(session));
    if (!found.length) { answer(response, 409, { message: 'Those sessions are gone already' }); return; }
    try { await dismissed.add(...found.map(sessionItem)); }
    catch (error) {
      console.error('Dashboard dismissed items:', (error as Error).message);
      answer(response, 500, { message: 'The sessions could not be cleared' }); return;
    }
    broadcast();
    answer(response, 200, { message: `Cleared ${found.length} ended ${found.length === 1 ? 'session' : 'sessions'}` });
  }
  /** Only a cache warning can go without anything being done about it. The agent's next turn makes a new one, with another ID. */
  async function dismiss(request: IncomingMessage, response: ServerResponse) {
    const id = (await readJson(request))?.id;
    if (typeof id !== 'string') { response.writeHead(400).end(); return; }
    if (!state.inbox.some(item => item.id === id && item.kind === 'agent-cache')) {
      answer(response, 409, { message: 'That warning is gone already' }); return;
    }
    try { await dismissed.add(id); }
    catch (error) {
      console.error('Dashboard dismissed items:', (error as Error).message);
      answer(response, 500, { message: 'The warning could not be dismissed' }); return;
    }
    broadcast();
    answer(response, 200, { message: 'Dismissed the cache warning' });
  }
  /** An answer to what an agent waits for: per question the picked labels and own words, or a decision with an optional reason. */
  async function answerAsk(request: IncomingMessage, response: ServerResponse) {
    const { id, ask, answers, allow, reason, shares, ...body } = await readJson(request, 64 * 1024) ?? {};
    const host = hosts.find(item => item === body.host);
    let given: AskAnswer | undefined;
    if (answers === undefined && shares === undefined && typeof allow === 'boolean' && (reason === undefined || (!allow && words(reason)))) {
      given = { allow, ...reason !== undefined && { reason: reason as string } };
    } else if (allow === undefined && reason === undefined && typeof answers === 'object' && answers
      && Object.values(answers).every(item => strings(item) && item.length <= 50 && item.every(text => words(text)))
      && (shares === undefined || (typeof shares === 'object' && shares && Object.values(shares).every(isShare)))) {
      given = { answers: answers as Record<string, string[]>, ...shares !== undefined && { shares: shares as Record<string, string> } };
    }
    if (typeof id !== 'string' || typeof ask !== 'string' || !host || !given) { response.writeHead(400).end(); return; }
    if (!options.agents) { response.writeHead(404).end(); return; }
    const reply = await options.agents.answer(host, id, ask, given);
    answer(response, reply.status, reply.body);
    void scan();
  }
  /** A flag that is set or left out. */
  const yes = (value: unknown): value is true | undefined => value === undefined || value === true;
  async function reply(request: IncomingMessage, response: ServerResponse) {
    const { id, at, text, ends, share: files, ...body } = await readJson(request, 64 * 1024) ?? {};
    const host = hosts.find(item => item === body.host);
    if (typeof id !== 'string' || !whole(at) || !yes(ends) || !(words(text) || (text === '' && files !== undefined)) || !host
      || (files !== undefined && !isShare(files))) { response.writeHead(400).end(); return; }
    if (!options.agents) { response.writeHead(404).end(); return; }
    const sent = await options.agents.reply(host, id, at, (text as string).replace(/\r\n?/g, '\n').trim(), ends, files as string | undefined);
    answer(response, sent.status, sent.body);
    void scan();
  }
  /** Answers what became of dropped files. Their names stay out of the console. */
  async function dropped(response: ServerResponse, run: (shares: ShareRequests) => Promise<object>) {
    if (!options.shares) { response.writeHead(404).end(); return; }
    try { answer(response, 200, await run(options.shares)); }
    catch (error) {
      // The page is gone, and its upload with it.
      if (response.destroyed) return;
      if (error instanceof Malformed) { answer(response, 400, { message: error.message }); return; }
      if (error instanceof Refused) { answer(response, 409, { message: error.message, ...error instanceof Gone && { gone: true, share: error.share } }); return; }
      console.error('Dashboard shares: a request failed');
      answer(response, 500, { message: 'The files could not be copied' });
    }
  }
  async function share(request: IncomingMessage, response: ServerResponse) {
    if (request.headers['content-type'] !== 'application/x-dev-mods-share') { response.writeHead(400).end(); return; }
    await dropped(response, shares => shares.add(request));
  }
  async function shareRemove(request: IncomingMessage, response: ServerResponse) {
    const { share: id, item } = await readJson(request) ?? {};
    if (!isShare(id) || !whole(item)) { response.writeHead(400).end(); return; }
    await dropped(response, async shares => { await shares.remove(id, item); return {}; });
  }
  /** Writes a recording down. What was said goes to the page only. */
  async function transcribe(request: IncomingMessage, response: ServerResponse) {
    if (request.headers['content-type'] !== VOICE) { response.writeHead(400).end(); return; }
    if (!options.voice) { response.writeHead(404).end(); return; }
    const gone = new AbortController();
    response.on('close', () => { if (!response.writableFinished) gone.abort(); });
    try { answer(response, 200, await options.voice.transcribe(request, gone.signal)); }
    catch (error) {
      // The owner cancelled it, or the page is gone.
      if (response.destroyed) return;
      const { message } = error as Error;
      if (error instanceof TooLong) { answer(response, 413, { message }); return; }
      if (error instanceof NoRecording) { answer(response, 400, { message }); return; }
      if (error instanceof Refused) { answer(response, 409, { message }); return; }
      // What a program prints when it fails could hold what was said, so only the page gets it.
      console.error('Dashboard voice: a recording was not written down:', (error as NodeJS.ErrnoException).code ?? 'whisper-cli failed');
      answer(response, 502, { message: error instanceof Untold ? message : 'The recording could not be written down' });
    }
  }
  /** The transcripts that pages have open. */
  const followed = new Set<ServerResponse>();
  /** An event stream of one agent's transcript. Only the page that asked gets it, and neither it nor its path goes to the console. */
  async function transcript(request: IncomingMessage, response: ServerResponse) {
    const query = new URL(request.url!, 'http://localhost').searchParams;
    const [id, count] = [query.get('id'), Number(query.get('count'))];
    const host = hosts.find(item => item === query.get('host'));
    if (!host || !id || !Number.isSafeInteger(count) || count < 1 || count > ENTRIES) { response.writeHead(400).end(); return; }
    const next = options.transcripts?.(host, id, count);
    if (!next) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
    response.flushHeaders();
    followed.add(response);
    const gone = new AbortController();
    response.on('close', () => { followed.delete(response); gone.abort(); });
    let [failed, sent] = [false, Date.now()];
    try {
      while (!gone.signal.aborted && !response.writableEnded) {
        let part: TranscriptPart | undefined;
        try { part = await next(); failed = false; }
        catch {
          if (!failed) part = { reset: true, entries: [], problem: 'The transcript can\'t be read right now.' };
          failed = true;
        }
        if (gone.signal.aborted || response.writableEnded) break;
        // A phone gives up a stream that says nothing for a minute.
        if (part || Date.now() - sent >= PULSE) {
          response.write(part ? `data: ${JSON.stringify(part)}\n\n` : ': still here\n\n');
          sent = Date.now();
        }
        if (response.writableNeedDrain) await once(response, 'drain', { signal: gone.signal });
        await pause(options.followInterval ?? 1000, undefined, { signal: gone.signal });
      }
    } catch { /* The page is gone. */ }
  }
  async function mockups(request: IncomingMessage, response: ServerResponse) {
    const { folder, number } = await readJson(request) ?? {};
    if (typeof folder !== 'string' || !whole(number)) { response.writeHead(400).end(); return; }
    await repository(response, folder, false, (repo, actions) => actions.mockups(repo, number));
  }
  async function mockupImage(request: IncomingMessage, response: ServerResponse) {
    const { folder, number, comment, index } = await readJson(request) ?? {};
    if (typeof folder !== 'string' || !whole(number) || !whole(comment) || !whole(index)) { response.writeHead(400).end(); return; }
    await repository(response, folder, false, (repo, actions) => actions.mockupImage(repo, number, comment, index));
  }
  async function mockupReview(request: IncomingMessage, response: ServerResponse) {
    const { folder, number, comment, approve, text, id, at, ends, ...body } = await readJson(request, 64 * 1024) ?? {};
    const host = hosts.find(item => item === body.host);
    if (typeof folder !== 'string' || !whole(number) || !whole(comment) || typeof approve !== 'boolean' || typeof id !== 'string'
      || !whole(at) || !yes(ends) || !host || !(words(text) || (approve && text === ''))) { response.writeHead(400).end(); return; }
    await repository(response, folder, false, (repo, actions) =>
      actions.reviewMockups(repo, number, { comment, approve, text: text as string, host, id, at, ends }));
    void scan();
  }
  /** A request on one pull request's review. What the owner wrote and GitHub answered stay out of the console. */
  async function reviewed(response: ServerResponse, folder: unknown, run: (repo: RepoSnapshot, reviews: ReviewRequests) => Promise<object>) {
    const repo = state.repos.find(item => item.folder === folder);
    if (!repo || !options.reviews) { response.writeHead(404).end(); return; }
    try { answer(response, 200, await run(repo, options.reviews)); }
    catch (error) {
      if (error instanceof Refused) {
        answer(response, 409, { message: error.message, ...error instanceof Outdated && { outdated: true } }); return;
      }
      console.error('Dashboard review: a request failed');
      answer(response, 502, { message: 'GitHub could not be read. Try again in a moment.' });
    }
  }
  async function review(request: IncomingMessage, response: ServerResponse) {
    const { folder, number } = await readJson(request) ?? {};
    if (typeof folder !== 'string' || !whole(number)) { response.writeHead(400).end(); return; }
    await reviewed(response, folder, (repo, reviews) => reviews.open(repo, number));
  }
  async function reviewDraft(request: IncomingMessage, response: ServerResponse) {
    const { folder, number, change } = await readJson(request, 64 * 1024) ?? {};
    const asked = changeOf(change);
    if (typeof folder !== 'string' || !whole(number) || !asked) { response.writeHead(400).end(); return; }
    await reviewed(response, folder, (repo, reviews) => reviews.change(repo, number, asked));
    void scan();
  }
  async function reviewSend(request: IncomingMessage, response: ServerResponse) {
    // Every character of a summary can take six in JSON.
    const { folder, number, head, rev, summary } = await readJson(request, 512 * 1024) ?? {};
    if (typeof folder !== 'string' || !whole(number) || !isCommit(head) || !whole(rev) || typeof summary !== 'string' || summary.includes('\0')) {
      response.writeHead(400).end(); return;
    }
    await reviewed(response, folder, (repo, reviews) => reviews.send(repo, number, { head, rev, summary }));
    void scan();
  }
  async function reviewResume(request: IncomingMessage, response: ServerResponse) {
    const { folder, number, ...body } = await readJson(request) ?? {};
    const host = hosts.find(item => item === body.host);
    if (typeof folder !== 'string' || !whole(number) || !host) { response.writeHead(400).end(); return; }
    await reviewed(response, folder, async (repo, reviews) => {
      const { status, body } = await reviews.resume(repo, number, host);
      // The agent's own answer, such as a start that may still happen.
      if (status !== 200) throw new Refused(body.message);
      return body;
    });
    void scan();
  }
  /** A request on phone access. A code goes to the page only. */
  async function phones(response: ServerResponse, run: (remote: RemoteRequests) => Promise<object>) {
    if (!options.remote) { response.writeHead(404).end(); return; }
    try { answer(response, 200, await run(options.remote)); }
    catch (error) {
      if (error instanceof Refused) { answer(response, 409, { message: error.message }); return; }
      console.error('Dashboard phone access: a request failed');
      answer(response, 500, { message: 'That did not work. Try again.' });
    }
  }
  async function turnOn(request: IncomingMessage, response: ServerResponse) {
    if ((await readJson(request))?.on !== true) { response.writeHead(400).end(); return; }
    await phones(response, async remote => ({ message: await remote.turnOn() }));
  }
  async function removeDevice(request: IncomingMessage, response: ServerResponse) {
    const id = (await readJson(request))?.id;
    if (typeof id !== 'string') { response.writeHead(400).end(); return; }
    await phones(response, async remote => {
      try { await remote.remove(id, response); }
      catch { throw new Refused('That phone gets nothing from now on, but devices.json could not be written. Remove it again before you restart the dashboard.'); }
      return {};
    });
  }
  /** Runs an agent request; a bug in one must not end the server. */
  async function guarded(run: typeof start, request: IncomingMessage, response: ServerResponse) {
    try { await run(request, response); }
    catch (error) {
      console.error('Dashboard agents:', (error as Error).message);
      if (!response.headersSent) answer(response, 500, { message: 'That did not work. See the dashboard\'s terminal.' });
    }
  }
  /** `remote`: it came to the listener that the Tailscale route points to. */
  async function handle(request: IncomingMessage, response: ServerResponse, remote: boolean) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (!remote) {
      const port = (server.address() as { port: number }).port;
      if (![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(request.headers.host ?? '') || forwarded(request)) {
        response.writeHead(403).end(); return;
      }
    }
    const supplied = Buffer.from(String(request.headers['x-dashboard-token'] ?? ''));
    const secret = Buffer.from(token);
    const authorized = supplied.length === secret.length && timingSafeEqual(supplied, secret);
    let pathname: string;
    try { pathname = decodeURIComponent((request.url ?? '').split('?')[0]); }
    catch { response.writeHead(400).end(); return; }
    if (remote && !await options.remote!.admit!(request, response, pathname, token)) return;
    if (request.method === 'GET' && pathname === '/api/instance') {
      const challenge = new URL(request.url!, 'http://localhost').searchParams.get('challenge');
      if (!challenge || !/^[a-f0-9]{64}$/.test(challenge)) {
        response.writeHead(400).end(); return;
      }
      response.writeHead(200, { 'Content-Type': 'text/plain' })
        .end(createHmac('sha256', token).update(challenge).digest('hex'));
      return;
    }
    if (request.method === 'POST' || pathname.startsWith('/api/')) {
      if (!authorized) { response.writeHead(403).end(); return; }
      if (request.method === 'GET' && pathname === '/api/state') {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(shown())); return;
      }
      if (request.method === 'GET' && pathname === '/api/events') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        clients.add(response);
        send(response);
        response.on('close', () => { clients.delete(response); behind.delete(response); });
        return;
      }
      if (request.method === 'GET' && pathname === '/api/transcript') { await transcript(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/home-view') {
        await saveHomeView(request, response); return;
      }
      if (request.method === 'POST' && pathname === '/api/planet') {
        await savePlanet(request, response); return;
      }
      if (request.method === 'POST' && pathname === '/api/merge') { await merge(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/merge-ready') { await mergeReady(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/batch') { await batch(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/search') { await search(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/changes') { await changes(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/commit') { await commit(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/push') { await push(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/cleanup') { await cleanup(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/update') { await update(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/start') { await guarded(start, request, response); return; }
      if (request.method === 'POST' && pathname === '/api/session-start') { await guarded(startSession, request, response); return; }
      if (request.method === 'POST' && pathname === '/api/agent') { await guarded(act, request, response); return; }
      if (request.method === 'POST' && pathname === '/api/sessions-clear') { await clearSessions(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/inbox-dismiss') { await dismiss(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/answer') { await guarded(answerAsk, request, response); return; }
      if (request.method === 'POST' && pathname === '/api/reply') { await guarded(reply, request, response); return; }
      if (request.method === 'POST' && pathname === '/api/share') { await share(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/share-remove') { await shareRemove(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/transcribe') { await transcribe(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/mockups') { await mockups(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/mockup-image') { await mockupImage(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/review') { await review(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/review-draft') { await reviewDraft(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/review-send') { await reviewSend(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/review-resume') { await reviewResume(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/mockup-review') { await mockupReview(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/pairing') { await phones(response, asked => asked.pair()); return; }
      if (request.method === 'POST' && pathname === '/api/remote') { await turnOn(request, response); return; }
      if (request.method === 'POST' && pathname === '/api/device-remove') { await removeDevice(request, response); return; }
      response.writeHead(404).end(); return;
    }
    if (request.method !== 'GET') { response.writeHead(405).end(); return; }
    if (options.preview && pathname === '/') {
      // Fragments are not sent to the server. The preview entrypoint is distinct.
      const open = new URL(request.url!, 'http://localhost').searchParams.get('open');
      const target = open && SCREEN.test(open) ? open : '/index.html';
      response.writeHead(302, { Location: `${target}#${token}` }).end(); return;
    }
    const root = resolve(options.web);
    let file = resolve(join(root, pathname === '/' ? 'index.html' : pathname));
    if (!file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
    // Screen addresses such as /repos have no extension; the page routes them itself.
    // A repository folder may hold a dot, so its address counts too. So may the ID of a session.
    if (!extname(file) || /^\/(repos\/[^/]+(\/pulls\/\d+)?|agents\/[^/]+\/[^/]+)\/*$/.test(pathname)) file = join(root, 'index.html');
    try {
      const data = await readFile(file);
      response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' });
      response.end(data);
    } catch {
      if (!response.headersSent) response.writeHead(404);
      response.end();
    }
  }
  const server = createServer((request, response) => handle(request, response, false));
  /** Opens the listener for phones, on a free port of loopback. */
  async function listen(): Promise<Listener> {
    const second = createServer((request, response) => {
      handle(request, response, true).catch((error: Error) => {
        console.error('Dashboard phone access: a request failed:', (error as NodeJS.ErrnoException).code ?? error.name);
        response.destroy();
      });
    });
    await new Promise<void>((success, failure) => {
      second.once('error', failure);
      second.listen(0, '127.0.0.1', () => { second.off('error', failure); success(); });
    });
    return { port: (second.address() as { port: number }).port, close: () => new Promise(done => {
      second.close(() => done());
      second.closeAllConnections();
    }) };
  }
  let port = options.port;
  for (;;) {
    try {
      await new Promise<void>((success, failure) => {
        server.once('error', failure);
        server.listen(port, '127.0.0.1', () => { server.off('error', failure); success(); });
      });
      break;
    } catch (error) {
      if (options.fixed || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= 65535) throw error;
      port++;
    }
  }
  let scanning = false;
  let again = false;
  let closed = false;
  /** Reads everything again and tells the pages. One asked for during another follows it, as that one may have missed the change. */
  async function scan(): Promise<void> {
    if (closed) return;
    if (scanning) { again = true; return; }
    scanning = true;
    again = false;
    try {
      const snapshot = await readSnapshot();
      state = { ...state, ...snapshot, updated: Date.now(), error: '' };
    } catch (error) {
      const message = (error as Error).message;
      if (message !== state.error) console.error('Dashboard rescan:', message);
      state = { ...state, error: message };
    } finally { scanning = false; }
    broadcast();
    if (again) await scan();
  }
  options.remote?.attach?.(listen, broadcast);
  const timer = setInterval(() => { if (!scanning) void scan(); }, options.scanInterval ?? 3000);
  return {
    port: (server.address() as { port: number }).port, token,
    get subscribers() { return clients.size; },
    get followers() { return followed.size; },
    /** A merge, commit, push or clean up is under way. */
    get writing() { return merging.size + writing.size > 0; },
    /** Reads the state again, so that the pages know what comes next. */
    scan,
    close: async () => {
      closed = true;
      clearInterval(timer);
      for (const client of [...clients, ...followed]) client.end();
      await new Promise<void>(success => server.close(() => success()));
    },
  };
}
