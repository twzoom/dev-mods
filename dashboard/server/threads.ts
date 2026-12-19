/** The dashboard's subscriptions to threads of the local Codex daemon. */
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { CodexThread } from '../../plugins/gh-status/hooks/gh.ts';
import type { AppServer } from './codex.ts';
import type { HookSession } from './sessions.ts';
import type { SessionState } from '../types.ts';

export type LiveThread = {
  id: string; name: string; cwd: string; transcript?: string; state: SessionState; at: number;
  /** The turn that runs now. */
  turn?: string;
  turnAt?: number;
  /** A terminal joined this thread. Closing the dashboard must leave its turns alone. */
  terminal?: boolean;
  /** How the last turn ended, when it did not complete. */
  last?: string;
};
type Line = { id: string; cwd?: string; transcript?: string; name?: string; turnAt?: number };

/** What only the owner can answer. The agent shows as waiting until Open terminal takes it over. */
const ASKS = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval',
  'item/tool/requestUserInput', 'mcpServer/elicitation/request', 'execCommandApproval', 'applyPatchApproval'];
const waitingForOwner = (flags?: string[]) => flags?.some(flag => ['waitingOnApproval', 'waitingOnUserInput'].includes(flag));

export class Threads {
  private readonly live = new Map<string, LiveThread>();
  private readonly waiting = new Map<string, () => void>();
  private readonly attached = new WeakSet<AppServer>();
  private readonly starting = new Set<Promise<string>>();
  private recovering = 0;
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

  list(): LiveThread[] { return [...this.live.values()]; }

  /** The agents a stop would interrupt. */
  running(): LiveThread[] { return this.list().filter(thread => thread.turn && !thread.terminal); }

  /** Whether an update of Codex would end an agent: one that works, waits or is being started. */
  busy(): boolean { return this.recovering > 0 || this.starting.size > 0 || this.list().some(thread => thread.turn); }

  start(thread: CodexThread): Promise<string> {
    const started = this.begin(thread).finally(() => { this.starting.delete(started); });
    this.starting.add(started);
    return started;
  }

  /** A start that outlives `close()` would open an app-server that nothing ends. */
  private open() { if (this.closed) throw new Error('The dashboard is stopping'); }

  private async begin({ cwd, model, effort, prompt, name }: CodexThread): Promise<string> {
    this.open();
    const server = await this.connect();
    this.open();
    const { thread } = await server.request('thread/start', { cwd, model }) as { thread: { id: string; path?: string } };
    this.live.set(thread.id, { id: thread.id, name, cwd, transcript: thread.path ?? undefined, state: 'started', at: this.now() });
    void this.write('started', this.live.get(thread.id)!);
    try {
      // The name is only for people: an agent without one still works.
      await server.request('thread/name/set', { threadId: thread.id, name }).catch(() => {});
      this.open();
      const { turn } = await server.request('turn/start', {
        threadId: thread.id, model, effort, input: [{ type: 'text', text: prompt, text_elements: [] }],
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

  /** Interrupts the agent and lets go of it. Rejects when it keeps working, so nothing else may take it over. */
  async stop(id: string) {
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
    // Other clients may still be subscribed, so the daemon need not unload this thread.
    try { await server.request('thread/unsubscribe', { threadId: id }); }
    finally {
      // thread/closed may have arrived before the reply and already queued the final event.
      if (this.live.get(id) === thread) await this.end(id);
      else await this.writing;
    }
  }

  /** Stay subscribed so Stop, approvals, usage and the current turn still track the same agent. */
  handOver(session: Line) {
    const thread = this.live.get(session.id);
    if (thread) thread.terminal = true;
    return this.write(thread?.state ?? 'ended', { ...session, turnAt: thread?.turnAt }, { terminal: true });
  }

  /** The owner says that a session this dashboard does not follow is over, also one a terminal had. */
  async dismiss(session: Line) {
    if (this.live.has(session.id)) throw new Error('That Codex session is open here. Stop it instead.');
    await this.write('ended', session, { terminal: false });
  }

  /** The daemon can outlive the dashboard. Only rejoin named threads still loaded there. */
  async recover(sessions: HookSession[]) {
    const candidates = sessions.filter(s => s.host === 'codex' && s.name && s.event !== 'ended');
    if (!candidates.length || this.closed) return;
    this.recovering++;
    try {
      const server = await this.connect();
      if (this.closed) return;
      const { data } = await server.request('thread/loaded/list', {}) as { data: string[] };
      for (const session of candidates) {
        if (this.closed) return;
        if (!data.includes(session.id)) {
          if (!session.terminal) void this.write('ended', session);
          continue;
        }
        await this.rejoin(server, session).catch(error => console.error('Dashboard Codex rejoin:', error.message));
      }
    } catch (error) {
      // Losing the connection is not evidence that any agent has stopped.
      console.error('Dashboard Codex recovery:', (error as Error).message);
    } finally { this.recovering--; }
    await this.writing;
  }

  private async rejoin(server: AppServer, session: HookSession) {
    const { thread } = await server.request('thread/resume', { threadId: session.id }) as {
      thread: { id: string; cwd: string; path?: string; turns: { id: string; status: string }[];
        status: { type: string; activeFlags?: string[] } };
    };
    if (this.closed || thread.id !== session.id || !session.name) return;
    const turn = thread.turns.findLast(item => item.status === 'inProgress')?.id;
    this.live.set(thread.id, { id: thread.id, name: session.name, cwd: thread.cwd, transcript: thread.path,
      at: session.at, terminal: session.terminal, turn, turnAt: session.turnAt ?? session.at,
      state: turn ? (waitingForOwner(thread.status.activeFlags) ? 'waiting' : 'working') : 'finished' });
  }

  /** Only stop work that has no terminal. Closing the client releases the other subscriptions. */
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.starting]);
    await Promise.allSettled(this.list().filter(thread => !thread.terminal).map(thread => this.stop(thread.id)));
    await this.writing;
  }

  private async connect() {
    const server = await this.server();
    if (this.attached.has(server)) return server;
    this.attached.add(server);
    server.hold(...ASKS);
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
      if (turn.status !== 'completed') thread.last = turn.status;
      this.waiting.get(threadId)?.();
    });
    server.on('thread/status/changed', params => {
      const { threadId, status } = params as { threadId: string; status: { type: string; activeFlags?: string[] } };
      const thread = this.live.get(threadId);
      if (status.type === 'active' && thread?.turn) {
        this.change(threadId, waitingForOwner(status.activeFlags) ? 'waiting' : 'working', thread.turn);
      }
    });
    server.onExit(() => {
      const lost = this.list();
      this.live.clear();
      for (const { id } of lost) this.waiting.get(id)?.();
      if (!this.closed) void this.recover(lost.map(thread => ({ ...thread, host: 'codex', event: thread.state })));
    });
    return server;
  }

  private change(id: string, state: SessionState, turn?: string) {
    const thread = this.live.get(id);
    if (!thread) return;
    const newTurn = turn && turn !== thread.turn;
    if (newTurn) thread.turnAt = this.now();
    if (thread.state !== state) thread.at = this.now();
    thread.state = state;
    thread.turn = turn;
    thread.last = undefined;
    if (newTurn) void this.write('working', thread);
  }

  private end(id: string): Promise<unknown> {
    const thread = this.live.get(id);
    if (!thread) return this.writing;
    this.live.delete(id);
    return this.write('ended', thread, thread.terminal ? { terminal: true } : {});
  }

  /** Codex has no hook for the end of a session, so its event file gets lines from here too. */
  private write(event: SessionState, { id, cwd, transcript, name, turnAt }: Line, more: { terminal?: boolean } = {}): Promise<unknown> {
    const line = JSON.stringify({ v: 1, event, session: id, cwd: cwd ?? null, transcript: transcript ?? null,
      time: this.now(), name, turnAt, ...more }) + '\n';
    this.writing = this.writing.then(async () => {
      await mkdir(this.events, { recursive: true });
      await appendFile(join(this.events, `codex-${id}.jsonl`), line);
    }).catch(error => { console.error('Dashboard sessions:', (error as Error).message); });
    return this.writing;
  }
}
