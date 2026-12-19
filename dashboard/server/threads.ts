/** The Codex agents this dashboard started: threads of its app-server, which end when the dashboard stops. */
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
  /** How the last turn ended, when it did not complete. */
  last?: string;
};
type Line = { id: string; cwd?: string; transcript?: string; name?: string };

/** What only the owner can answer. The agent shows as waiting until Open terminal takes it over. */
const ASKS = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval',
  'item/tool/requestUserInput', 'mcpServer/elicitation/request', 'execCommandApproval', 'applyPatchApproval'];

export class Threads {
  private readonly live = new Map<string, LiveThread>();
  private readonly waiting = new Map<string, () => void>();
  /** A stopped thread can still belong to Codex. Keep it guarded even after a timeout. */
  private readonly releasing = new Map<string, () => void>();
  private readonly attached = new WeakSet<AppServer>();
  /** Turns that ended, maybe before the answer to their start was read. */
  private readonly ended = new Set<string>();
  private readonly starting = new Set<Promise<string>>();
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
  running(): LiveThread[] { return this.list().filter(thread => thread.turn); }

  /** Whether an update of Codex would end an agent: one that works, waits or is being started. */
  busy(): boolean { return this.starting.size > 0 || this.running().length > 0; }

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
      if (!this.ended.has(turn.id)) this.change(thread.id, 'working', turn.id);
    } catch (error) {
      // Preserve the start error. The ended row can still be opened, so guard it like any other stop.
      await this.stop(thread.id).catch(() => {});
      throw error;
    }
    return thread.id;
  }

  /** Interrupts the agent and lets go of it. Rejects when it keeps working, so nothing else may take it over. */
  async stop(id: string) {
    const thread = this.live.get(id);
    if (!thread && !this.releasing.has(id)) return;
    const server = await this.server();
    if (thread?.turn) {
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
    if (!this.live.has(id) && !this.releasing.has(id)) return;
    const closed = Promise.withResolvers<void>();
    this.releasing.set(id, closed.resolve);
    let timer: NodeJS.Timeout | undefined;
    try {
      const reply = await server.request('thread/unsubscribe', { threadId: id }) as { status: string };
      if (reply.status === 'notLoaded') this.released(id);
      // Even 'unsubscribed' leaves the thread loaded until the grace period expires.
      await Promise.race([closed.promise, new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for thread/closed')), this.patience);
      })]);
    } catch (error) {
      if (this.releasing.has(id)) {
        throw new Error(`The agent stopped, but Codex did not release the session. Try again shortly. ${(error as Error).message}`);
      }
    } finally {
      clearTimeout(timer);
      await this.end(id);
    }
  }

  private released(id: string) {
    this.releasing.get(id)?.();
    this.releasing.delete(id);
  }

  /** A terminal drives the session now. Until Codex says more, this keeps a second one from opening. */
  handOver(session: Line) { return this.write('ended', session, { terminal: true }); }

  /** Ends what an earlier dashboard could not: its agents went with it, and only this class writes names. */
  async recover(sessions: HookSession[]) {
    for (const session of sessions) {
      if (session.host === 'codex' && session.name && !session.terminal && session.event !== 'ended') void this.write('ended', session);
    }
    await this.writing;
  }

  /** Stops every agent; one that does not answer ends with the app-server. */
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.starting]);
    await Promise.allSettled(this.list().map(thread => this.stop(thread.id)));
    await this.writing;
  }

  private async connect() {
    const server = await this.server();
    if (this.attached.has(server)) return server;
    this.attached.add(server);
    server.hold(...ASKS);
    server.on('thread/closed', params => this.released((params as { threadId: string }).threadId));
    server.on('turn/started', params => {
      const { threadId, turn } = params as { threadId: string; turn: { id: string } };
      this.change(threadId, 'working', turn.id);
    });
    server.on('turn/completed', params => {
      const { threadId, turn } = params as { threadId: string; turn: { id: string; status?: string } };
      this.ended.add(turn.id);
      this.change(threadId, 'finished');
      const thread = this.live.get(threadId);
      if (thread && turn.status !== 'completed') thread.last = turn.status;
      this.waiting.get(threadId)?.();
    });
    server.on('thread/status/changed', params => {
      const { threadId, status } = params as { threadId: string; status: { type: string; activeFlags?: string[] } };
      const thread = this.live.get(threadId);
      if (status.type === 'active' && thread?.turn) {
        this.change(threadId, status.activeFlags?.length ? 'waiting' : 'working', thread.turn);
      }
    });
    server.onExit(() => {
      for (const id of this.releasing.keys()) this.released(id);
      for (const { id } of this.list()) { void this.end(id); this.waiting.get(id)?.(); }
    });
    return server;
  }

  private change(id: string, state: SessionState, turn?: string) {
    const thread = this.live.get(id);
    if (!thread) return;
    if (thread.state !== state) thread.at = this.now();
    thread.state = state;
    thread.turn = turn;
    thread.last = undefined;
  }

  private end(id: string): Promise<unknown> {
    const thread = this.live.get(id);
    if (!thread) return this.writing;
    this.live.delete(id);
    return this.write('ended', thread);
  }

  /** Codex has no hook for the end of a session, so its event file gets lines from here too. */
  private write(event: 'started' | 'ended', { id, cwd, transcript, name }: Line, more: { terminal?: true } = {}): Promise<unknown> {
    const line = JSON.stringify({ v: 1, event, session: id, cwd: cwd ?? null, transcript: transcript ?? null,
      time: this.now(), name, ...more }) + '\n';
    this.writing = this.writing.then(async () => {
      await mkdir(this.events, { recursive: true });
      await appendFile(join(this.events, `codex-${id}.jsonl`), line);
    }).catch(error => { console.error('Dashboard sessions:', (error as Error).message); });
    return this.writing;
  }
}
