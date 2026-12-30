/** The dashboard's subscriptions to threads of the local Codex daemon. */
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { CodexThread, SessionThread } from '../../plugins/gh-status/hooks/gh.ts';
import { CodexError, type AppServer } from './codex.ts';
import { untitled, wordless } from './names.ts';
import type { HookSession } from './sessions.ts';
import { check, GONE, permission, visible, type Blocks } from './asks.ts';
import { Refused } from './git.ts';
import type { AgentAsk, AskAnswer, AskQuestion, Launch, SessionState } from '../types.ts';

export type LiveThread = {
  id: string; name: string; cwd: string; transcript?: string; state: SessionState; at: number;
  /** The turn that runs now. */
  turn?: string;
  turnAt?: number;
  /** A terminal joined this thread, at least once. Closing the dashboard must leave its turns alone. */
  terminal?: boolean;
  /** Started without a prompt, and no turn began yet. */
  blank?: true;
  /** How the last turn ended, when it did not complete. */
  last?: string;
  /** What it waits for, as far as the page can show and answer it. */
  asks?: AgentAsk[];
  /** Only async questions are open, so its turn goes on meanwhile. */
  works?: true;
  /** What it launched. */
  work?: Launch[];
};
type Line = { id: string; cwd?: string; transcript?: string; name?: string; turnAt?: number };

/** What only the owner can answer, on the page (see `shown`) or in a terminal. */
const ASKS = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval',
  'item/tool/requestUserInput', 'mcpServer/elicitation/request', 'execCommandApproval', 'applyPatchApproval'];
type Change = { path: string; kind: { type: string; move_path?: string | null }; diff: string };
type Pending = { request: number | string; method: string; params: any; at: number;
  /** Counts the versions of a file change, so an answer never lands on one the page did not show. */
  version: number };

/** What the page can offer of a request: only what it shows in full, and allows no more than once. */
function shown(id: string, { method, params, at }: Pending, changes?: Change[]): AgentAsk | undefined {
  if (method === 'item/commandExecution/requestApproval') {
    const { command, cwd, reason, networkApprovalContext: network } = params;
    // Input for a running terminal means nothing without that terminal.
    if (params.kind !== undefined && params.kind !== 'command') return;
    // More than the command: it would run with wider access than the sandbox gives.
    if (params.additionalPermissions) return;
    const text = [command, network && `network access: ${network.protocol} ${network.host}`, cwd && `cwd: ${cwd}`];
    return command || network ? permission(id, at, 'Command', visible(text.filter(Boolean).join('\n')), reason) : undefined;
  }
  if (method === 'item/fileChange/requestApproval') {
    // This one would allow a whole folder for the rest of the session.
    if (params.grantRoot || !changes?.length) return;
    const text = changes.map(({ path, kind, diff }) =>
      `${kind.type} ${path}${kind.move_path ? ` -> ${kind.move_path}` : ''}\n${diff}`).join('\n');
    return permission(id, at, 'File change', visible(text), params.reason);
  }
  if (method === 'item/tool/requestUserInput') {
    if (!Array.isArray(params.questions) || !params.questions.length || params.questions.some(item => item.isSecret)) return;
    return { id, at, kind: 'question', questions: params.questions.map(({ id, header, question, isOther, options }) =>
      ({ id, header, question, multi: false, options: options ?? [], other: isOther || !options?.length })) };
  }
}

/** Takes async questions and what answers them, live or replayed on rejoining a running turn. */
function message(thread: LiveThread, item: any, at: number) {
  if (item.type === 'userMessage') {
    const client = typeof item.clientId === 'string' ? item.clientId : '';
    if (client.startsWith('dashboard-denial-')) return;
    // Our steer names its question. A terminal sends plain words, with no question ID.
    thread.asks = client.startsWith('async-') ? thread.asks?.filter(ask => ask.id !== client) : undefined;
    return;
  }
  if (item.type !== 'agentMessage' || item.delivery !== 'async' || typeof item.id !== 'string'
    || !Array.isArray(item.questions) || !item.questions.length) return;
  const id = `async-${item.id}`;
  if (thread.asks?.some(ask => ask.id === id)) return;
  const questions: AskQuestion[] = [];
  for (const question of item.questions) {
    const { title, options } = question ?? {};
    if (typeof title !== 'string' || !title.trim() || (options != null &&
      (!Array.isArray(options) || !options.every(label => typeof label === 'string' && label.trim())))) return;
    questions.push({ id: String(questions.length + 1), question: title, multi: false, other: true,
      options: (options ?? []).map((label: string) => ({ label })) });
  }
  (thread.asks ??= []).push({ id, at, kind: 'question', questions });
}

const waitingForOwner = (flags?: string[]) => flags?.some(flag => ['waitingOnApproval', 'waitingOnUserInput'].includes(flag));

/** How often Codex may answer with an error about a subagent before it counts as gone. */
const REFUSALS = 3;
const NAMES = 200;
const brief = (value: string) => { const text = value.replace(/\s+/g, ' ').trim(); return text.length > NAMES ? `${text.slice(0, NAMES)}…` : text; };
const AGENT_STATES: Record<string, Launch['result']> = { completed: 'finished', errored: 'failed', interrupted: 'stopped', shutdown: 'stopped', notFound: 'stopped' };

/**
 * Takes one item of a thread into what it launched. Codex reports the end of a command or subagent on the thread that
 * launched it, also after its turn (seen with 0.180).
 * `replay`: the item is history, and no change of a subagent's own thread told that it went on after an end.
 */
function launched(work: Launch[], item: any, now: number, done: boolean, replay = false) {
  const at = Number.isSafeInteger(item.startedAtMs) ? item.startedAtMs : now;
  const end = Number.isSafeInteger(item.completedAtMs) ? item.completedAtMs : now;
  const over = (launch: Launch | undefined, result: Launch['result']) => {
    if (!launch) return;
    if (launch.endedAt === undefined) { launch.endedAt = end; launch.result = result; }
    // Its thread told that it is over before anything told how.
    else if (launch.result === 'unknown') launch.result = result;
  };
  const again = (launch: Launch) => { if (replay) Object.assign(launch, { endedAt: undefined, result: undefined }); };
  const agent = (id: string, more: Partial<Launch> = {}) => {
    let launch = work.find(entry => entry.id === id);
    if (!launch) work.push(launch = { id, toolUseId: item.id, kind: 'subagent', startedAt: at, ...more });
    return launch;
  };
  if (item.type === 'commandExecution' && ['agent', 'unifiedExecStartup'].includes(item.source)) {
    let launch = work.find(entry => entry.toolUseId === item.id);
    if (!launch) {
      // Codex has no words of the agent for a command, only the command. Its parsed form leaves out the shell around it.
      const parsed = item.commandActions?.map((action: any) => action?.command).filter((text: unknown) => typeof text === 'string').join(' && ');
      work.push(launch = { id: item.id, toolUseId: item.id, kind: 'command', description: brief(parsed || String(item.command ?? '')) || undefined, startedAt: at });
    }
    if (item.status !== 'inProgress') over(launch, item.status === 'completed' && !item.exitCode ? 'finished' : item.status === 'declined' ? 'stopped' : 'failed');
  } else if (item.type === 'subAgentActivity' && typeof item.agentThreadId === 'string') {
    const launch = agent(item.agentThreadId, { type: String(item.agentPath ?? '').split('/').at(-1) || undefined });
    if (item.kind === 'completed') over(launch, 'finished');
    else if (item.kind === 'interrupted') over(launch, 'stopped');
    else again(launch);
  } else if (item.type === 'collabAgentToolCall' && done) {
    for (const [id, state] of Object.entries<any>(item.agentsStates ?? {})) {
      const result = AGENT_STATES[state?.status];
      if (result) over(agent(id), result);
      else if (['running', 'pendingInit'].includes(state?.status)) again(agent(id));
      else agent(id);
    }
  }
}

const runs = (thread: LiveThread) => thread.work?.some(item => item.endedAt === undefined) ?? false;

export class Threads {
  private readonly live = new Map<string, LiveThread>();
  private readonly waiting = new Map<string, () => void>();
  private readonly attached = new WeakSet<AppServer>();
  private readonly starting = new Set<Promise<string>>();
  private recovering = 0;
  /** Sessions that nobody has asked Codex about since the connection was lost, by ID. */
  private readonly lost = new Map<string, HookSession>();
  private retry?: NodeJS.Timeout;
  /** How many times in a row Codex could not be asked. */
  private failures = 0;
  private pending = new Map<string, Pending>();
  /** The file changes of items that are not done yet, which an approval names only by their ID. */
  private changes = new Map<string, Change[]>();
  /** Async questions the page answered, per thread until its turn ends. They outlast a lost connection, so none is answered twice. */
  private readonly claims = new Map<string, Set<string>>();
  private requests = 0;
  private closed = false;
  private writing: Promise<unknown> = Promise.resolve();
  private readonly server: () => Promise<AppServer>;
  private readonly events: string;
  private readonly now: () => number;
  private readonly patience: number;

  constructor(server: () => Promise<AppServer>, directory: string, now = Date.now, patience = 10_000) {
    this.server = server; this.now = now; this.patience = patience;
    this.events = join(directory, 'events', 'sessions');
  }

  list(): LiveThread[] {
    return [...this.live.values()].map(thread => {
      const blocking = this.asks(thread.id);
      const open = this.unanswered(thread);
      // Blocking requests first: the turn waits for those.
      const asks = [...blocking, ...open];
      const works = open.length > 0 && !blocking.length && thread.turn !== undefined && thread.state !== 'waiting';
      // Nothing tells a command that the turn waits for from one it leaves running, until the turn is over.
      const work = thread.work?.filter(item => item.kind !== 'command' || !thread.turn || item.startedAt < (thread.turnAt ?? thread.at));
      return { ...thread, ...work && { work: work.map(item => ({ ...item })) }, asks: asks.length ? asks : undefined, ...works && { works } };
    });
  }

  private unanswered({ id, asks = [] }: LiveThread) { return asks.filter(ask => !this.claims.get(id)?.has(ask.id)); }

  private asks(thread: string): AgentAsk[] {
    return [...this.pending].flatMap(([key, pending]) => pending.params.threadId === thread
      ? shown(`${key}-${pending.version}`, pending, this.changes.get(pending.params.itemId)) ?? [] : []);
  }

  /** Answers what the agent waits for. */
  async answer(id: string, ask: string, answer: AskAnswer, blocks: Blocks = new Map()): Promise<void> {
    const thread = this.live.get(id);
    if (!thread) throw new Refused(GONE);
    const question = this.unanswered(thread).find(item => item.id === ask);
    if (question?.kind === 'question' && 'answers' in answer) return this.steer(thread, question, answer, blocks);
    const found = this.asks(id).find(item => item.id === ask);
    const key = ask.slice(0, ask.lastIndexOf('-'));
    const pending = this.pending.get(key);
    if (!found || !pending) throw new Refused(GONE);
    check(found, answer);
    const server = await this.server();
    // The connection may have ended meanwhile, and its requests with it.
    if (this.pending.get(key) !== pending) throw new Refused(GONE);
    server.respond(pending.request, 'answers' in answer
      ? { answers: Object.fromEntries(Object.entries(answer.answers).map(([key, answers]) =>
        [key, { answers: [...answers, ...blocks.has(key) ? [blocks.get(key)!] : []] }])) }
      : { decision: answer.allow ? 'accept' : 'decline' });
    this.pending.delete(key);
    if (!('allow' in answer) || answer.allow || !answer.reason) return;
    // A refusal carries no words of its own. The tag tells its reason from a terminal's answer to an async question.
    await server.request('turn/steer', { threadId: id, expectedTurnId: pending.params.turnId,
      clientUserMessageId: `dashboard-denial-${ask}`,
      input: [{ type: 'text', text: answer.reason, text_elements: [] }] })
      .catch(() => { throw new Error('Denied, but the reason did not reach Codex'); });
  }

  /** Answers an async question in the turn that runs. */
  private async steer(thread: LiveThread, question: AgentAsk & { kind: 'question' }, answer: Extract<AskAnswer, { answers: unknown }>, blocks: Blocks) {
    check(question, answer);
    const { id, turn } = thread;
    const server = await this.server();
    if (this.live.get(id) !== thread || !turn || thread.turn !== turn || !this.unanswered(thread).includes(question)) throw new Refused(GONE);
    // Claimed before the send: without a reply from Codex, the turn may still have got the answer.
    const claims = this.claims.get(id) ?? new Set();
    this.claims.set(id, claims.add(question.id));
    // The agent sees only the text, and other questions can be open too.
    const text = question.questions.map(({ id, question }) =>
      [question, ...answer.answers[id], blocks.get(id)].filter(Boolean).join('\n')).join('\n\n');
    await server.request('turn/steer', { threadId: id, expectedTurnId: turn, clientUserMessageId: question.id,
      input: [{ type: 'text', text, text_elements: [] }] }).catch(error => {
      if (!(error instanceof CodexError)) throw new Error('Could not confirm that Codex received the answer. Check the terminal.');
      claims.delete(question.id);
      // A terminal can have answered it, or the turn ended.
      const now = this.live.get(id);
      throw new Refused(now?.turn === turn && now.asks?.some(ask => ask.id === question.id)
        ? 'Codex did not take the answer. Try again, or answer it in its terminal.' : GONE);
    });
  }

  /** Whether the owner's next message can go on in this thread. */
  static rests(thread: LiveThread) { return thread.state === 'finished' && !thread.turn; }

  /** Starts the thread's next turn with the owner's message. Model and effort stay as they are. */
  async reply(id: string, text: string): Promise<void> {
    this.open();
    const server = await this.connect();
    const thread = this.live.get(id);
    if (!thread || !Threads.rests(thread)) throw new Refused('That agent went on meanwhile. Look at it again.');
    // A second message would find it working.
    thread.state = 'started';
    try {
      const { turn } = await server.request('turn/start', { threadId: id,
        input: [{ type: 'text', text, text_elements: [] }] }) as { turn: { id: string } };
      if (this.live.get(id)?.state === 'started') this.change(id, 'working', turn.id);
    } catch (error) {
      if (thread.state === 'started') thread.state = 'finished';
      throw error;
    }
  }

  /** The agents a stop would interrupt. */
  running(): LiveThread[] { return this.list().filter(thread => (thread.turn || runs(thread)) && !thread.terminal); }

  /** Whether an update of Codex would end an agent: one that works, waits or is being started. */
  busy(): boolean { return this.recovering > 0 || this.starting.size > 0 || this.list().some(thread => thread.turn || runs(thread)); }

  /** Codex uses its own for a missing model or effort. Without a prompt the thread waits for its first message. */
  start(thread: CodexThread | SessionThread): Promise<string> {
    const started = this.begin(thread).finally(() => { this.starting.delete(started); });
    this.starting.add(started);
    return started;
  }

  /** A start that outlives `close()` would open an app-server that nothing ends. */
  private open() { if (this.closed) throw new Error('The dashboard is stopping'); }

  private async begin({ cwd, prompt, name, model, effort, instructions }: SessionThread): Promise<string> {
    this.open();
    const server = await this.connect();
    this.open();
    const { thread } = await server.request('thread/start',
      { cwd, ...model && { model }, ...instructions && { developerInstructions: instructions } }) as { thread: { id: string; path?: string } };
    this.live.set(thread.id, { id: thread.id, name, cwd, transcript: thread.path ?? undefined, state: 'started', at: this.now(), work: [] });
    void this.write('started', this.live.get(thread.id)!);
    try {
      // The name is only for people: an agent without one still works.
      await server.request('thread/name/set', { threadId: thread.id, name }).catch(() => {});
      this.open();
      if (!prompt) {
        const live = this.live.get(thread.id);
        if (live?.state === 'started') Object.assign(live, { state: 'finished', blank: true });
        return thread.id;
      }
      const { turn } = await server.request('turn/start', {
        threadId: thread.id, ...model && { model }, ...effort && { effort }, input: [{ type: 'text', text: prompt, text_elements: [] }],
      }) as { turn: { id: string } };
      // A notification can precede the reply, even one for a waiting or completed turn.
      if (this.live.get(thread.id)?.state === 'started') this.change(thread.id, 'working', turn.id);
    } catch (error) {
      // Preserve the start error.
      await this.stop(thread.id).catch(() => {});
      throw error;
    }
    return thread.id;
  }

  /**
   * Interrupts the agent and lets go of it. Rejects when it keeps working, so nothing else may take it over. `closed`: no terminal
   * is open on it any more.
   */
  async stop(id: string, closed = false) {
    const thread = this.live.get(id);
    if (!thread) return;
    const server = await this.server();
    if (this.live.get(id) !== thread) throw new Error('The Codex session changed. Check it again.');
    if (thread.turn) {
      let timer: NodeJS.Timeout | undefined;
      const stopped = new Promise<boolean>(done => {
        this.waiting.set(id, () => done(true));
        timer = setTimeout(() => done(false), this.patience);
      });
      try {
        await server.request('turn/interrupt', { threadId: id, turnId: thread.turn });
        if (!await stopped) throw new Error('Codex did not stop. Try again in a moment.');
      } catch (error) {
        // The turn ended by itself, or with the app-server.
        if (this.live.get(id)?.turn) throw error;
      } finally { clearTimeout(timer); this.waiting.delete(id); }
    }
    if (this.live.get(id) !== thread) { await this.writing; return; }
    if (thread.turn) throw new Error('Another turn started. Check the session before stopping it.');
    if (closed && thread.terminal) thread.terminal = false;
    // Other clients may still be subscribed, so the daemon need not unload this thread.
    try { await server.request('thread/unsubscribe', { threadId: id }); }
    finally {
      // thread/closed may have arrived before the reply and already queued the final event.
      if (this.live.get(id) === thread) await this.end(id);
      else await this.writing;
    }
  }

  /** Stay subscribed so Stop, approvals, usage and the current turn still track the same agent. */
  async handOver(session: Line) {
    this.lost.delete(session.id);
    if (!this.live.has(session.id) && session.name) {
      // It ended here before, so follow it again: its messages come from both sides from now on.
      const at = this.now();
      try { await this.rejoin(await this.connect(), { ...session, host: 'codex', event: 'finished', at, turnAt: session.turnAt ?? at, terminal: true }); }
      catch (error) { console.error('Dashboard Codex rejoin:', (error as Error).message); }
    }
    const thread = this.live.get(session.id);
    if (thread) thread.terminal = true;
    return this.write(thread?.state ?? 'ended', { ...session, turnAt: thread?.turnAt }, { terminal: true });
  }

  /** The owner says that a session this dashboard does not follow is over, also one a terminal had. */
  async dismiss(session: Line) {
    if (this.live.has(session.id)) throw new Error('That Codex session is open here. Stop it instead.');
    this.lost.delete(session.id);
    await this.write('ended', session, { terminal: false });
  }

  /** The daemon can outlive the dashboard. Only rejoin named threads still loaded there. */
  async recover(sessions: HookSession[]) {
    const candidates = sessions.filter(s => s.host === 'codex' && s.name && s.event !== 'ended');
    if (!candidates.length || this.closed) return;
    for (const session of candidates) this.lost.set(session.id, session);
    this.recovering++;
    try {
      const server = await this.connect();
      if (this.closed) return;
      const { data } = await server.request('thread/loaded/list', {}) as { data: string[] };
      for (const session of candidates) {
        if (this.closed) return;
        // Dismissed or rejoined meanwhile.
        if (this.lost.get(session.id) !== session) continue;
        if (!data.includes(session.id)) {
          this.lost.delete(session.id);
          if (!session.terminal) void this.write('ended', session);
          continue;
        }
        try {
          await this.rejoin(server, session);
          this.lost.delete(session.id);
        } catch (error) {
          // Without an answer the connection is gone again; what Codex refuses it refuses the next time too.
          if (!(error instanceof CodexError)) throw error;
          this.lost.delete(session.id);
          // Codex can't go on with a thread that never had a turn, and it held nothing.
          if (untitled(session.name)) void this.write('ended', session);
          else console.error('Dashboard Codex rejoin:', error.message);
        }
      }
      this.failures = 0;
    } catch (error) {
      // Losing the connection is not evidence that any agent has stopped.
      if (!this.failures++) console.error('Dashboard Codex recovery:', (error as Error).message);
    } finally {
      this.recovering--;
      this.recoverLater();
    }
    await this.writing;
  }

  /** An update of Codex ends the connection and refuses a new one until it is done. */
  private recoverLater() {
    if (this.closed || !this.lost.size || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.recover([...this.lost.values()]);
    }, this.patience * 2 ** Math.min(this.failures, 5)).unref();
  }

  private async rejoin(server: AppServer, session: HookSession) {
    const { thread } = await server.request('thread/resume', { threadId: session.id }) as {
      thread: { id: string; cwd: string; name?: string | null; path?: string; turns: { id: string; status: string; items?: unknown[] }[];
        status: { type: string; activeFlags?: string[] } };
    };
    if (this.closed || thread.id !== session.id || !session.name) return;
    const active = thread.turns.findLast(item => item.status === 'inProgress');
    const turn = active?.id;
    // Without its items nobody knows what it launched before.
    const work: Launch[] | undefined = thread.turns.every(item => Array.isArray(item.items)) ? [] : undefined;
    if (work) for (const { items } of thread.turns) for (const item of items!) launched(work, item, session.at, true, true);
    // The files hold no words of the owner, so only Codex knows what a session without an issue is about.
    const name = thread.name && wordless(thread.name) === wordless(session.name) ? thread.name : session.name;
    const live: LiveThread = { work, id: thread.id, name, ...untitled(name) && !thread.turns.length && { blank: true }, cwd: thread.cwd, transcript: thread.path,
      at: session.at, terminal: session.terminal, turn, turnAt: session.turnAt ?? session.at,
      state: turn ? (waitingForOwner(thread.status.activeFlags) ? 'waiting' : 'working') : 'finished' };
    for (const item of active?.items ?? []) message(live, item, session.at);
    this.live.set(thread.id, live);
    // The end of a subagent can have come while nobody listened. From here on its events count.
    await Promise.all((work ?? []).filter(item => item.kind === 'subagent' && item.endedAt === undefined).map(item => this.settle(server, item)));
  }

  /** Asks whether a subagent still works. Without an answer it counts as running, and is asked again. */
  private async settle(server: AppServer, item: Launch, refused = 0): Promise<void> {
    const child = await server.request('thread/read', { threadId: item.id }).catch(error => {
      refused = error instanceof CodexError ? refused + 1 : 0;
      return refused < REFUSALS ? undefined : {};
    }) as { thread?: { status?: { type?: string } } } | undefined;
    // Its own events can have told meanwhile, and the connection or its agent can be gone.
    if (item.endedAt !== undefined || this.closed || ![...this.live.values()].some(({ work }) => work?.includes(item))) return;
    if (!child) setTimeout(() => { void this.settle(server, item, refused); }, this.patience).unref();
    else if (child.thread?.status?.type !== 'active') Object.assign(item, { endedAt: this.now(), result: 'unknown' });
  }

  /** Lets go of the agents without stopping any: they go on in the daemon, and the next dashboard rejoins them. */
  async leave() {
    // One that is being started has no turn yet, so it would be lost.
    while (this.starting.size) await Promise.allSettled([...this.starting]);
    this.closed = true;
    clearTimeout(this.retry);
    await this.writing;
  }

  /** Only stop work that has no terminal. Closing the client releases the other subscriptions. */
  async close() {
    this.closed = true;
    clearTimeout(this.retry);
    await Promise.allSettled([...this.starting]);
    await Promise.allSettled(this.list().filter(thread => !thread.terminal).map(thread => this.stop(thread.id)));
    await this.writing;
  }

  private async connect() {
    const server = await this.server();
    if (this.attached.has(server)) return server;
    this.attached.add(server);
    server.hold(...ASKS);
    server.onRequest((request, method, params) => {
      if (!(params as any)?.threadId) return;
      this.pending.set(String(++this.requests), { request, method, params, at: this.now(), version: 0 });
    });
    server.on('serverRequest/resolved', params => {
      const { requestId } = params as { requestId: number | string };
      for (const [key, item] of this.pending) if (item.request === requestId) this.pending.delete(key);
    });
    const changed = (itemId: string, changes: Change[]) => {
      this.changes.set(itemId, changes);
      for (const item of this.pending.values()) if (item.params.itemId === itemId) item.version++;
    };
    server.on('item/started', params => {
      const { item, threadId } = params as { threadId: string; item: { type: string; id: string; changes: Change[] } };
      if (item.type === 'fileChange') changed(item.id, item.changes);
      this.item(threadId, item, false);
    });
    server.on('item/fileChange/patchUpdated', params => {
      const { itemId, changes } = params as { itemId: string; changes: Change[] };
      changed(itemId, changes);
    });
    server.on('item/completed', params => {
      const { item, threadId, turnId, completedAtMs } = params as { threadId: string; turnId: string; completedAtMs?: number; item: { id: string } };
      const thread = this.live.get(threadId);
      if (thread?.turn && thread.turn === turnId) message(thread, item, completedAtMs ?? this.now());
      this.changes.delete(item.id);
      this.item(threadId, item, true);
    });
    server.on('thread/closed', params => {
      const { threadId } = params as { threadId: string };
      this.waiting.get(threadId)?.();
      void this.end(threadId);
    });
    server.on('turn/started', params => {
      const { threadId, turn } = params as { threadId: string; turn: { id: string } };
      this.change(threadId, 'working', turn.id);
    });
    server.on('turn/completed', params => {
      const { threadId, turn } = params as { threadId: string; turn: { id: string; status?: string } };
      const thread = this.live.get(threadId);
      if (!thread || (thread.turn && thread.turn !== turn.id)) return;
      this.change(threadId, 'finished');
      this.forget(threadId);
      if (turn.status !== 'completed') thread.last = turn.status;
      this.waiting.get(threadId)?.();
    });
    server.on('thread/status/changed', params => {
      const { threadId, status } = params as { threadId: string; status: { type: string; activeFlags?: string[] } };
      const thread = this.live.get(threadId);
      this.child(threadId, status.type === 'active');
      if (status.type === 'active' && thread?.turn) {
        this.change(threadId, waitingForOwner(status.activeFlags) ? 'waiting' : 'working', thread.turn);
      }
    });
    server.onExit(() => {
      const lost = [...this.live.values()];
      this.live.clear();
      this.pending.clear();
      this.changes.clear();
      for (const { id } of lost) this.waiting.get(id)?.();
      if (!this.closed) void this.recover(lost.map(thread => ({ ...thread, host: 'codex', event: thread.state })));
    });
    return server;
  }

  private item(threadId: string, item: unknown, done: boolean) {
    const thread = this.live.get(threadId);
    if (!thread?.work) return;
    launched(thread.work, item, this.now(), done);
    // A command that ended within its turn is of no more use, and a long turn has many.
    if (thread.turn) thread.work = thread.work.filter(entry => entry.kind !== 'command' || entry.endedAt === undefined);
  }

  /** A subagent is a thread of its own. It can go on after its end, when its agent asks for more. How it ended comes on its agent's thread. */
  private child(id: string, active: boolean) {
    for (const { work } of this.live.values()) {
      const launch = work?.find(item => item.kind === 'subagent' && item.id === id);
      if (!launch || active === (launch.endedAt === undefined)) continue;
      if (active) Object.assign(launch, { endedAt: undefined, result: undefined });
      else Object.assign(launch, { endedAt: this.now(), result: 'unknown' });
    }
  }

  private change(id: string, state: SessionState, turn?: string) {
    const thread = this.live.get(id);
    if (!thread) return;
    const newTurn = turn && turn !== thread.turn;
    if (turn !== thread.turn) { delete thread.asks; this.claims.delete(id); }
    if (newTurn) {
      delete thread.blank;
      thread.turnAt = this.now();
      thread.work = thread.work?.filter(item => item.kind !== 'command' || item.endedAt === undefined);
    }
    if (thread.state !== state) thread.at = this.now();
    thread.state = state;
    thread.turn = turn;
    thread.last = undefined;
    if (newTurn) void this.write('working', thread);
  }

  private forget(thread: string) {
    for (const [key, item] of this.pending) if (item.params.threadId === thread) this.pending.delete(key);
  }

  private end(id: string): Promise<unknown> {
    this.forget(id);
    const thread = this.live.get(id);
    if (!thread) return this.writing;
    this.live.delete(id);
    this.claims.delete(id);
    return this.write('ended', thread, thread.terminal === undefined ? {} : { terminal: thread.terminal });
  }

  /** Codex has no hook for the end of a session, so its event file gets lines from here too. */
  private write(event: SessionState, { id, cwd, transcript, name, turnAt }: Line, more: { terminal?: boolean } = {}): Promise<unknown> {
    const line = JSON.stringify({ v: 1, event, session: id, cwd: cwd ?? null, transcript: transcript ?? null,
      time: this.now(), name: wordless(name), turnAt, ...more }) + '\n';
    this.writing = this.writing.then(async () => {
      await mkdir(this.events, { recursive: true });
      await appendFile(join(this.events, `codex-${id}.jsonl`), line);
    }).catch(error => { console.error('Dashboard sessions:', (error as Error).message); });
    return this.writing;
  }
}
