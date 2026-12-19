/** The Codex agents this dashboard started: threads of its app-server, which end when the dashboard stops. */
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { CodexThread } from '../../plugins/gh-status/hooks/gh.ts';
import type { AppServer } from './codex.ts';
import type { SessionState } from '../types.ts';

export type LiveThread = {
  id: string; name: string; cwd: string; transcript?: string; state: SessionState; at: number;
  /** The turn that runs now. */
  turn?: string;
};

/** What only the owner can answer. The agent shows as waiting until Open terminal takes it over. */
const ASKS = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval',
  'item/tool/requestUserInput', 'mcpServer/elicitation/request', 'execCommandApproval', 'applyPatchApproval'];

export class Threads {
  private readonly live = new Map<string, LiveThread>();
  private readonly waiting = new Map<string, () => void>();
  private readonly attached = new WeakSet<AppServer>();
  /** Turns that ended, maybe before the answer to their start was read. */
  private readonly ended = new Set<string>();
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

  async start({ cwd, model, effort, prompt, name }: CodexThread): Promise<string> {
    const server = await this.connect();
    const { thread } = await server.request('thread/start', { cwd, model }) as { thread: { id: string; path?: string } };
    this.live.set(thread.id, { id: thread.id, name, cwd, transcript: thread.path ?? undefined, state: 'started', at: this.now() });
    try {
      // The name is only for people: an agent without one still works.
      await server.request('thread/name/set', { threadId: thread.id, name }).catch(() => {});
      const { turn } = await server.request('turn/start', {
        threadId: thread.id, model, effort, input: [{ type: 'text', text: prompt, text_elements: [] }],
      }) as { turn: { id: string } };
      if (!this.ended.has(turn.id)) this.change(thread.id, 'working', turn.id);
    } catch (error) {
      await server.request('thread/unsubscribe', { threadId: thread.id }).catch(() => {});
      await this.end(thread.id);
      throw error;
    }
    return thread.id;
  }

  /** Interrupts the agent and lets go of it. Rejects when it keeps working, so nothing else may take it over. */
  async stop(id: string) {
    const thread = this.live.get(id);
    if (!thread) return;
    const server = await this.server();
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
        // An app-server that ended took the agent with it.
        if (this.live.has(id)) throw error;
      } finally { clearTimeout(timer); this.waiting.delete(id); }
    }
    if (!this.live.has(id)) return;
    await server.request('thread/unsubscribe', { threadId: id });
    await this.end(id);
  }

  /** Stops every agent; one that does not answer ends with the app-server. */
  async close() {
    await Promise.allSettled(this.list().map(thread => this.stop(thread.id)));
    await this.writing;
  }

  private async connect() {
    const server = await this.server();
    if (this.attached.has(server)) return server;
    this.attached.add(server);
    server.hold(...ASKS);
    server.on('turn/started', params => {
      const { threadId, turn } = params as { threadId: string; turn: { id: string } };
      this.change(threadId, 'working', turn.id);
    });
    server.on('turn/completed', params => {
      const { threadId, turn } = params as { threadId: string; turn: { id: string } };
      this.ended.add(turn.id);
      this.change(threadId, 'finished');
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
  }

  /** Codex has no hook for the end of a session, so its event file gets the line from here. */
  private end(id: string): Promise<unknown> {
    const thread = this.live.get(id);
    if (!thread) return this.writing;
    this.live.delete(id);
    const line = JSON.stringify({ v: 1, event: 'ended', session: id, cwd: thread.cwd, transcript: thread.transcript ?? null,
      time: this.now(), name: thread.name }) + '\n';
    this.writing = this.writing.then(async () => {
      await mkdir(this.events, { recursive: true });
      await appendFile(join(this.events, `codex-${id}.jsonl`), line);
    }).catch(error => { console.error('Dashboard sessions:', (error as Error).message); });
    return this.writing;
  }
}
