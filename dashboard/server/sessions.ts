import { hash } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, open, readdir, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import { Asks } from './asks.ts';
import { slug } from './github.ts';
import { Launches } from './launches.ts';
import { untitled } from './names.ts';
import { Messages } from './messages.ts';
import { Threads, type LiveThread } from './threads.ts';
import { FIX_WINDOW } from '../ci.ts';
import { clearable } from '../ended.ts';
import { requestItem, sessionItem, type Dismissed } from './dismissed.ts';
import { hasWork, SETTLE, waitOf, type Snapshot, type WaitInput } from '../waits.ts';
import type { AgentAsk, CiStart, ClosedPr, ConflictStart, Launch, Repo, Session, SessionAction, SessionGroup, SessionHost, SessionState } from '../types.ts';
import type { FlowNote } from './watch.ts';
import type { Issue, Pr } from '../../plugins/gh-status/types/index.d.ts';

const AGENTS_EVERY = 15000;
const NOTE_SLACK = 60_000;
const HIDE_AFTER = 7 * 24 * 3600000;
/** The same for a session whose issue is finished. */
const HIDE_FINISHED = 24 * 3600000;
const EVENTS: SessionState[] = ['started', 'working', 'waiting', 'finished', 'ended'];
const GROUPS: SessionGroup[] = ['needs-input', 'working', 'review', 'completed'];
const FILE = /^(claude|codex)-([\w-]{1,128})\.jsonl$/;

export type HookSession = {
  host: SessionHost; id: string; event: SessionState; at: number;
  cwd?: string; transcript?: string; notification?: string;
  /** Only lines of this dashboard's own Codex threads have these: their name, and that a terminal took them over. */
  name?: string; terminal?: boolean;
  turnAt?: number;
  /** While it waits for the owner: when its last turn ended, if none began since. Then a subagent asks. */
  overAt?: number;
  /** What still ran when the last turn ended. */
  snapshot?: Snapshot;
  /** When its process began, as far as the lines tell. */
  bornAt?: number;
  /** How the session started, only after that line. A compaction goes on in the same process. */
  source?: string;
  /** A turn began in it at some time. */
  used?: boolean;
};
/** `short` is the ID `claude attach` and `claude stop` take, which only background sessions have. */
export type Agent = { id: string; cwd: string; status: string; startedAt: number; name?: string; short?: string;
  /** Claude Code says that it needs the owner to go on. In a turn that can be left from the one before. */
  blocked?: boolean;
  /** Claude Code says that it is done and needs nothing. In a turn that can be left from the one before. */
  done?: boolean;
  /** The row told no status, so `done` is only a guess. */
  defaulted?: boolean };
/** What an action on a listed session needs. The paths stay on the server. */
export type Target = { actions: SessionAction[]; short?: string; cwd?: string; transcript?: string; name?: string };
/** `since` holds, per session, the earliest moment its current status can have begun. */
export type Agents = { rows: Agent[]; readAt: number; since: Map<string, number>;
  /** When each session's latest observed turn began. */
  turns?: Map<string, number>;
  /** Since which read each blocked session is known to be blocked. */
  asked?: Map<string, number>;
  /** When a blocked session was seen to ask anew, for those seen without the request before. */
  renewed?: Map<string, number> };
/** For Clean up and branch updates: where each session works, and the stopped background Claude sessions. */
export type Presence = {
  /** `busy`: it may still run. `working`: it is in a turn or a review, so its branch must not move. */
  places: { cwds: string[]; repo?: string; issue?: number; worktree?: string; busy: boolean; working?: boolean }[];
  stopped: { id: string; short: string; name?: string; cwd: string }[];
  /** `claude agents` just answered; without that a new session may be missing. */
  fresh: boolean;
};
/** A repository's checkout folder and the worktrees Git lists for it. */
export type Place = { repo: Repo; path: string; worktrees: { folder?: string; branch?: string }[];
  issues?: Issue[]; prs?: Pr[]; fetchedAt?: number; stale?: boolean;
  mockups?: Map<number, { url: string; at: number; answered: boolean }>;
  merged?: Map<number, number>;
  /** Per issue, its newest pull request that was merged or closed. */
  closed?: Map<number, ClosedPr>;
  /** The dashboard's automatic CI starts. */
  fixes?: readonly CiStart[];
  /** The same for conflicts. */
  resolves?: readonly ConflictStart[] };

const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;

/** What the `finished` line says still runs. A missing field means that Claude Code or an older hook did not tell. */
function snapshotOf(data: any): Snapshot | undefined {
  if (data.event !== 'finished') return;
  const known = Array.isArray(data.tasks) && data.tasks.every((task: any) => typeof task?.id === 'string' && /^[\w-]{1,128}$/.test(task.id));
  const tasks = known ? data.tasks.map((task: any) => ({ id: task.id, type: text(task.type) })) : undefined;
  return { at: data.time, tasks, crons: Number.isSafeInteger(data.crons) ? data.crons : undefined };
}

/** One hook line for the session named by its file; anything unexpected is dropped. */
export function parseLine(line: string, host: SessionHost, id: string): HookSession | undefined {
  let data: any;
  try { data = JSON.parse(line); } catch { return; }
  if (data?.v !== 1 || data.session !== id || !EVENTS.includes(data.event) || !Number.isSafeInteger(data.time)) return;
  if (data.event === 'waiting' && data.notification === 'idle_prompt') return;
  return { host, id, event: data.event, at: data.time, cwd: text(data.cwd),
    transcript: text(data.transcript), notification: text(data.notification), name: text(data.name),
    terminal: typeof data.terminal === 'boolean' ? data.terminal : undefined,
    turnAt: Number.isSafeInteger(data.turnAt) && data.turnAt <= data.time ? data.turnAt : undefined,
    snapshot: snapshotOf(data), source: data.event === 'started' ? text(data.source) : undefined };
}

type Tail = { offset: number; identity: string; rest: Buffer; session?: HookSession };

export class SessionsWatch {
  private watcher?: FSWatcher;
  private identity?: string;
  private files = new Map<string, Tail>();
  private closed = false;
  private primed = false;
  private scanning?: Promise<void>;
  private again = false;
  private readonly directory: string;
  private readonly changed: (session: HookSession) => void;
  constructor(directory: string, changed: (session: HookSession) => void) {
    this.directory = directory; this.changed = changed;
  }

  sessions(): HookSession[] {
    return [...this.files.values()].flatMap(tail => tail.session ? [tail.session] : []);
  }

  reconcile(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.scanning) { this.again = true; return this.scanning; }
    this.scanning = (async () => {
      do { this.again = false; await this.scan(); } while (this.again && !this.closed);
    })().finally(() => { this.scanning = undefined; });
    return this.scanning;
  }

  private async scan() {
    await mkdir(this.directory, { recursive: true });
    const info = await stat(this.directory);
    if (this.closed) return;
    const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
    if (!this.watcher || identity !== this.identity) {
      this.watcher?.close();
      const watcher = watch(this.directory, () => { void this.reconcile().catch(() => {}); });
      watcher.on('error', () => { watcher.close(); if (this.watcher === watcher) this.watcher = undefined; });
      this.watcher = watcher;
      this.identity = identity;
    }
    const names = new Set((await readdir(this.directory)).filter(name => FILE.test(name)));
    for (const name of this.files.keys()) if (!names.has(name)) this.files.delete(name);
    for (const name of names) {
      if (this.closed) return;
      try { await this.read(name); } catch { /* The next scan retries. */ }
    }
    // Lines already there at start are history: they set state without announcing it.
    this.primed = true;
  }

  private async read(name: string) {
    const [, host, id] = FILE.exec(name)!;
    const path = join(this.directory, name);
    const info = await stat(path);
    const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
    let tail = this.files.get(name);
    if (!tail || tail.identity !== identity || info.size < tail.offset) {
      tail = { offset: 0, identity, rest: Buffer.alloc(0) };
      this.files.set(name, tail);
    }
    if (info.size === tail.offset) return;
    const added = Buffer.alloc(info.size - tail.offset);
    const handle = await open(path, 'r');
    let count: number;
    try { ({ bytesRead: count } = await handle.read(added, 0, added.length, tail.offset)); }
    finally { await handle.close(); }
    tail.offset += count;
    const data = Buffer.concat([tail.rest, added.subarray(0, count)]);
    const end = data.lastIndexOf(10) + 1;
    tail.rest = data.subarray(end);
    for (const line of data.subarray(0, end).toString('utf8').split('\n')) {
      const next = parseLine(line, host as SessionHost, id);
      if (!next) continue;
      const before = tail.session;
      // Claude's service restarts a session whose process was lost, and a finished one can be compacted. Neither begins a
      // turn: that takes a line of its own. What the old process ran is over.
      if (before && host === 'claude' && (before.event === 'finished' || before.overAt !== undefined)
        && ['resume', 'compact'].includes(next.source ?? '')) {
        // A prompt that was open is gone with its process.
        const rest = before.overAt === undefined ? before : { ...before, event: 'finished' as const, at: before.overAt, notification: undefined, overAt: undefined };
        tail.session = { ...rest, bornAt: next.source === 'resume' ? next.at : before.bornAt };
        if (this.primed && !this.closed) this.changed(tail.session);
        continue;
      }
      const born = next.event === 'ended' || next.source !== undefined && next.source !== 'compact';
      tail.session = { ...next, snapshot: next.snapshot ?? (born ? undefined : tail.session?.snapshot),
        bornAt: born ? next.at : tail.session?.bornAt,
        // A compaction can come in the middle of a turn.
        turnAt: next.turnAt ?? (next.event === 'working' || next.event === 'started' && next.source !== 'compact' ? next.at : tail.session?.turnAt),
        overAt: next.event !== 'waiting' ? undefined : before?.event === 'finished' ? before.at : before?.overAt,
        cwd: next.cwd ?? tail.session?.cwd, name: next.name ?? tail.session?.name,
        terminal: next.terminal ?? tail.session?.terminal,
        // One that goes on from before was used, even if its first lines are missing.
        used: before?.used || !['started', 'ended'].includes(next.event) || !['startup', undefined].includes(next.source) };
      if (this.primed && !this.closed) this.changed(tail.session);
    }
  }

  close() { this.closed = true; this.watcher?.close(); }
}

export function parseAgents(output: string): Agent[] {
  const data = JSON.parse(output);
  if (!Array.isArray(data)) throw Error('Expected a list of agents');
  return data.flatMap(row => {
    const id = text(row?.sessionId);
    if (!id || !/^[\w-]{1,128}$/.test(id)) return [];
    return [{ id, cwd: text(row.cwd) ?? '', status: text(row.status) ?? text(row.state) ?? 'done',
      startedAt: Number.isSafeInteger(row.startedAt) ? row.startedAt : 0, name: text(row.name),
      ...row.state === 'blocked' && { blocked: true },
      ...row.state === 'done' && { done: true },
      ...!text(row.status) && !text(row.state) && { defaulted: true },
      short: row.kind === 'background' && /^[a-f0-9]{8}$/.test(row.id) ? row.id : undefined }];
  });
}

const busyStatus = (status: string) => status === 'busy' || status === 'working';

/** `claude agents`, read at most every 15 seconds; a failed read keeps the last good result. */
export function claudeAgents(directory: string, now = Date.now, run = commandRunner(directory)) {
  let latest: Agents | undefined;
  let attempted: number | undefined;
  let busy: Promise<void> | undefined;
  /** Between turns with a request. An open prompt is one of its own. */
  const blocked = (row?: Agent) => row?.blocked === true && stateOf(row.status) === 'finished';
  const read = async () => {
    const started = now();
    const result = await run(['claude', 'agents', '--json', '--all']);
    if (result.exitCode) return;
    const rows = parseAgents(result.stdout);
    const since = new Map(rows.map(row => {
      const before = latest?.rows.find(item => item.id === row.id);
      // A changed status began some time after the previous read, which is all that is known.
      // A blocked session whose process ends goes on with the same request.
      const same = before?.status === row.status || blocked(before) && blocked(row);
      const began = !before ? row.startedAt : same ? latest!.since.get(row.id)! : latest!.readAt;
      return [row.id, began];
    }));
    const turns = new Map(rows.map(row => {
      const before = latest?.rows.find(item => item.id === row.id);
      const began = busyStatus(row.status) && !(before && busyStatus(before.status)) ? since.get(row.id) : latest?.turns?.get(row.id);
      return [row.id, began ?? row.startedAt];
    }));
    const asked = new Map(rows.flatMap(row => {
      if (!blocked(row)) return [];
      return [[row.id, latest?.asked?.get(row.id) ?? started] as const];
    }));
    // Only a request that was seen to be made. One that was there at the first read can be of any age.
    const renewed = new Map(rows.flatMap(row => {
      const before = latest?.rows.find(item => item.id === row.id);
      const at = !row.blocked || !before ? undefined : before.blocked ? latest!.renewed?.get(row.id) : started;
      return at === undefined ? [] : [[row.id, at] as const];
    }));
    latest = { rows, readAt: started, since, turns, asked, renewed };
  };
  return {
    current: () => latest,
    /** `force` skips the wait between reads, for a session that was just started or stopped. */
    async update(force = false): Promise<void> {
      if (busy && force) await busy;
      if (busy) return busy;
      if (!force && attempted !== undefined && now() - attempted < AGENTS_EVERY) return Promise.resolve();
      attempted = now();
      busy = read().catch(() => {}).finally(() => { busy = undefined; });
      return busy;
    },
  };
}

function within(folder: string, path: string): boolean {
  const rest = relative(folder, path);
  return rest === '' || !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep);
}

/** The repository, worktree, branch and issue a working folder belongs to. */
export function locate(cwd: string | undefined, places: Place[]) {
  if (!cwd || !isAbsolute(cwd)) return {};
  let best: { place: Place; folder: string; branch?: string } | undefined;
  for (const place of places) {
    for (const entry of [{ folder: place.path, branch: undefined }, ...place.worktrees]) {
      if (!entry.folder || !within(entry.folder, cwd)) continue;
      const deeper = !best || relative(best.folder, entry.folder) !== '' && within(best.folder, entry.folder);
      const named = best && relative(best.folder, entry.folder) === '' && entry.branch;
      if (deeper || named) best = { place, folder: entry.folder, branch: entry.branch };
    }
  }
  if (!best) return {};
  const inside = relative(best.place.path, cwd).split(sep);
  const numbered = inside[0] === '.claude' && inside[1] === 'worktrees' ? inside[2] : undefined;
  const linked = relative(best.place.path, best.folder) === '' ? undefined : basename(best.folder);
  const worktree = numbered ?? linked;
  // A worktree Git has not listed yet must not borrow the main checkout's branch.
  const branch = numbered && linked !== numbered ? undefined : best.branch?.replace(/^refs\/heads\//, '');
  const issue = /^\d+$/.exec(worktree ?? '')?.[0] ?? /^issue\/(\d+)-/.exec(branch ?? '')?.[1];
  return { repo: best.place.repo.folder, worktree, branch, issue: issue ? Number(issue) : undefined };
}

const groupOf = (state: SessionState): SessionGroup =>
  state === 'waiting' ? 'needs-input' : state === 'finished' ? 'review' : state === 'ended' ? 'completed' : 'working';

const stateOf = (status: string): SessionState =>
  // A background session has only `state` until its process answers.
  status === 'idle' || status === 'blocked' ? 'finished' : status === 'waiting' ? 'waiting' : STOPPED.includes(status) ? 'ended' : 'working';

/** A blocked agent without its request: one whose process ended is then like any that is done. */
const settled = ({ blocked, ...agent }: Agent): Agent => ({ ...agent, status: agent.status === 'blocked' ? 'done' : agent.status });

/** Statuses that say a session's process is gone. A `blocked` one goes on once the owner did what it needs. */
const STOPPED = ['done', 'stopped', 'failed'];
const gone = (agent: Agent) => !agent.defaulted && STOPPED.includes(agent.status);
/** Its turn was over when its process ended, so nothing was cut off. */
const resting = (agent?: Agent) => agent !== undefined && !agent.defaulted && agent.status === 'done' && agent.short !== undefined;
const isOpen = (session: Session, places: Place[]) => places.find(place => place.repo.folder === session.repo)
  ?.issues?.some(issue => issue.number === session.issue) ?? false;

/** Errs on busy: nothing is removed under a session that may still run. `fresh` says `claude agents` just answered. */
export function presence(rows: Session[], hooks: HookSession[], agents: Agent[], threads: LiveThread[],
  fresh: boolean): Presence {
  const agentOf = agentsOf(hooks, agents);
  const places = rows.map(row => {
    const hook = hooks.find(item => item.host === row.host && item.id === row.id);
    const agent = row.host === 'claude' ? agentOf(row.id) : undefined;
    const thread = row.host === 'codex' ? threads.find(item => item.id === row.id) : undefined;
    // A thread a terminal took over says nothing until its next hook line.
    const handed = row.state === 'ended' && Boolean(hook?.terminal);
    return { cwds: [thread?.cwd, hook?.cwd, agent?.cwd].filter(cwd => cwd !== undefined), repo: row.repo, issue: row.issue,
      worktree: row.worktree, working: handed || ['started', 'working', 'waiting'].includes(row.state)
        || ['plan-review', 'code-review', 'fixing-ci', 'fixing-conflict'].includes(row.phase ?? ''),
      // An `ended` hook line may be older than what runs now, and a terminal may hold the session.
      busy: row.state !== 'ended' || Boolean(hook?.terminal) || Boolean(agent && !gone(agent)) || Boolean(thread) };
  });
  const stopped = !fresh ? [] : agents.flatMap(agent => {
    const hook = hooks.find(item => item.host === 'claude' && agentOf(item.id) === agent);
    if (!agent.short || !agent.cwd || !gone(agent)) return [];
    if (hook && (hook.terminal || hook.event !== 'ended')) return [];
    return [{ id: hook?.id ?? agent.id, short: agent.short, name: agent.name, cwd: agent.cwd }];
  });
  return { places, stopped, fresh };
}

/**
 * Why an ended session is too old for the page, also while `claude agents` still lists it. Its issue counts as finished
 * only by a list of open issues from after its end.
 */
export function outdated(row: Session, places: Place[], now: number): 'finished' | 'old' | undefined {
  if (row.state !== 'ended' || row.group !== 'completed' || row.replies && row.unfinished) return;
  const place = row.issue === undefined ? undefined : places.find(item => item.repo.folder === row.repo);
  if (now - row.at > HIDE_AFTER) {
    // A listed agent may go on once its issue proves open.
    const unsure = place && !place.issues && row.host === 'claude' && row.actions?.includes('terminal');
    return unsure ? undefined : 'old';
  }
  if (clearable(row) && now - row.at > HIDE_FINISHED && place?.issues && (place.fetchedAt ?? 0) >= row.at && !isOpen(row, places)) return 'finished';
}

/** Agents start in the main checkout, so their name `<repo>-<issue>` tells the issue. */
function issueOf(name: string | undefined, repo?: string) {
  const number = repo && name?.startsWith(repo + '-') ? name.slice(repo.length + 1) : '';
  return /^[1-9]\d{0,8}$/.test(number) ? Number(number) : undefined;
}

/** Match the filename written by py-flow's dashboard_events when this session ran pr-flow start. */
function startedIssue(repo: Repo, host: SessionHost, id: string, notes: FlowNote[]) {
  const remote = slug(repo);
  const key = hash('sha256', `${remote}:in-work:${host}:${id}`);
  return notes.find(note => note.kind === 'in-work' && note.repo === remote && note.key === key)?.number;
}

/** The launcher names a session without an issue `<repo>: <start of the prompt>`. It can have gone to the folder of another repository. */
function titleOf(name: string | undefined, places: Place[]) {
  const repo = places.find(place => name?.startsWith(`${place.repo.name}: `))?.repo.name;
  return repo === undefined ? undefined : name!.slice(repo.length + 2);
}

/**
 * The owner can take every row off the page: by stopping or dismissing its agent, or else by hiding it. `gone` says that its
 * process is over already, so that Stop alone may change nothing.
 */
export const withWayOut = (actions: SessionAction[], gone = false): SessionAction[] =>
  actions.includes('dismiss') || actions.includes('stop') && !gone ? actions : [...actions, 'hide'];

/** Whether the owner hid this row and nothing happened in its session since. */
export const hidden = (row: Session, dismissed?: Pick<Dismissed, 'holds'>) =>
  row.actions?.includes('hide') === true && (dismissed?.holds(sessionItem(row), row.at) ?? false);

function actionsOf(row: { host: SessionHost; state: SessionState }, has: { short?: string; live: boolean; transcript?: string; terminal?: boolean; blank?: boolean }) {
  const ended = row.state === 'ended';
  const actions: SessionAction[] = [];
  // Codex cannot resume a fresh thread until the first turn creates its rollout.
  const ready = has.live && row.state !== 'started';
  if (row.host === 'claude' ? has.short : ready && !has.blank || (ended && !has.terminal)) actions.push('terminal');
  if (row.host === 'claude' ? has.short && !ended : ready) actions.push('stop');
  if (has.transcript) actions.push('transcript');
  // Nothing tells when such a session closes, so the owner does.
  if (row.host === 'codex' && !has.live && !ended) actions.push('dismiss');
  return actions;
}

/**
 * The hook that holds a prompt can outlive it: the tool's result, which ends it, comes only once an allowed command is done.
 * An agent that does not wait after the prompt began has left it. A subagent's prompt never shows as waiting.
 */
export function promptOver(hooks: HookSession[], agents?: Agents) {
  const agentOf = agentsOf(hooks, agents?.rows);
  return (session: string, ask: AgentAsk) => {
    const agent = agentOf(session);
    return !ask.sub && agent !== undefined && agent.status !== 'waiting' && agents!.readAt > ask.at;
  };
}

/** One row per session from the hook lines, `claude agents` and this dashboard's Codex threads, grouped and newest first. */
export function merge(hooks: HookSession[], agents: Agents | undefined, places: Place[], now: number,
  threads: LiveThread[] = [], notes: FlowNote[] = [], asks = new Map<string, AgentAsk[]>(),
  launches = new Map<string, Launch[]>(),
  /** When each session was last seen with an open prompt of `asks`. */
  seen = new Map<string, number>(),
  /** The requests of blocked agents that the owner dismissed. */
  dismissed?: Pick<Dismissed, 'holds'>): Session[] {
  const live = new Map(threads.map(thread => [thread.id, thread]));
  const listed = new Map(agents?.rows.map(row => [row.id, row]));
  const claimed = sameFolder(hooks, listed);
  const rows: Session[] = [];
  /** Whether the owner dismissed what this agent asks for, and it asked nothing since `at`. */
  const dealtWith = (agent: Agent, session: string, at: number) => agent.blocked === true
    && (dismissed?.holds(requestItem(session), at) ?? false);
  const add = (row: Omit<Session, 'group' | 'limited' | 'terminal' | 'repo' | 'issue' | 'branch' | 'worktree' | 'folder' | 'actions'>,
    cwd?: string, has: { short?: string; transcript?: string; terminal?: boolean; turnAt?: number; confirmedIdle?: boolean;
      /** Hook lines tell of this session, so `at` is when its turn ended. */
      hooked?: boolean;
      /** Claude's service ended the idle process; the session goes on with the next message. */
      rested?: boolean;
      /** Its turn ended with something that only the owner can do. A merge from this time on counts as done. */
      blocked?: number;
      /** The owner dismissed what its turn ended with, so it asks for nothing. */
      dealt?: boolean;
      /** Its turn ended with nothing left, by its CLI's word. */
      done?: boolean;
      /** The owner's next message can go on in it, as far as its CLI is concerned. */
      open?: boolean; asks?: AgentAsk[];
      /** `claude agents` lists it without a process. */
      gone?: boolean;
      /** No turn began in it yet. */
      unused?: boolean;
      /** Nothing told its name yet. */
      nameless?: boolean;
      wait?: Omit<WaitInput, 'now'> } = {}) => {
    const at = locate(cwd, places);
    const title = titleOf(row.name, places);
    const own = row.host === 'codex' && live.has(row.id);
    // One with a prompt has a row even if it ended before its first turn, so that the prompt is not lost without a word.
    const unused = title !== undefined && untitled(row.name) && has.unused === true;
    // It is gone, or Codex can't go on with it, and it held nothing.
    if (unused && (row.state === 'ended' || row.host === 'codex' && !own)) return;
    const blank = unused && row.state === 'finished';
    const found = has.wait && !blank && waitOf({ now, ...has.wait });
    // Its process is gone, so only work that was lost with it still matters.
    if (found && (row.state !== 'ended' || found.waits?.state === 'stalled')) {
      row = { ...row, waits: found.waits, ...found.work.length && { work: found.work } };
    }
    /** Its turn is over, but what it launched is not, so for everything else it is at work. */
    const busy = row.state === 'finished' && (row.waits?.state === 'running' || row.waits?.state === 'waking');
    if (busy) row = { ...row, state: 'working' };
    if (has.asks?.length) {
      const [first] = has.asks;
      row = { ...row, state: 'waiting', last: 'waiting', at: first.at, asks: has.asks,
        notification: first.kind === 'question' ? 'elicitation_dialog' : 'permission_prompt' };
    }
    const place = places.find(place => place.repo.folder === at.repo);
    let issue = at.issue;
    if (!at.worktree) {
      // A New session can run commands in a worktree while its own cwd stays in the main checkout.
      if (title !== undefined) issue = place && !unused ? startedIssue(place.repo, row.host, row.id, notes) : undefined;
      else issue = issueOf(row.name, place?.repo.name) ?? (has.nameless ? undefined : at.issue);
    }
    const session: Session = { ...row, ...at, ...title !== undefined && { title }, ...blank && { blank },
      issue, folder: cwd ? basename(cwd) : undefined,
      group: groupOf(row.state), terminal: has.terminal || undefined, limited: row.host === 'codex' && !own && row.state !== 'ended', actions: actionsOf(row, { ...has, live: own, blank }) };
    // Without the time it has no cache warning, as one that was dismissed waits for nobody.
    if (has.hooked && !blank && !has.dealt && (row.state === 'waiting' || row.state === 'finished' || has.rested)) session.idleSince = row.at;
    classify(session, place, notes, has.turnAt ?? row.at, Boolean(has.confirmedIdle), has.rested, blank ? undefined : has.blocked, has.dealt);
    if (session.phase === 'blocked') session.actions = [...session.actions!, 'dismiss'];
    session.actions = withWayOut(session.actions!, has.gone);
    if (isOpen(session, places)) session.unfinished = true;
    // A review or an automatic fix is still under way after the turn.
    if (has.open && !row.asks && !['plan-review', 'code-review', 'fixing-ci', 'fixing-conflict'].includes(session.phase ?? '')
      // The owner can have more to ask of one that is over, also after the dashboard stopped it.
      && (row.state === 'finished' || busy || session.phase === 'mockups' || row.state === 'ended' && session.repo !== undefined)) {
      session.replies = true;
      // A stopped one has only the time of its stop, so its cache notice can come a little late.
      if (has.hooked && !busy && !blank && !has.dealt) session.idleSince ??= row.at;
    }
    if (has.done && session.state === 'finished' && !blank) session.complete = true;
    rows.push(session);
  };
  for (const thread of threads) {
    add({ host: 'codex', id: thread.id, state: thread.state, last: thread.last ?? thread.state, at: thread.at, name: thread.name, ...thread.works && { works: true } },
      thread.cwd, { ...thread, hooked: true, confirmedIdle: thread.state === 'finished', open: Threads.rests(thread), unused: thread.blank,
        wait: { turnAt: thread.turnAt ?? thread.at, endedAt: thread.state === 'finished' ? thread.at : undefined,
          interrupted: thread.last !== undefined, launches: thread.work, complete: true } });
  }
  for (const hook of hooks) {
    if (hook.host === 'codex' && live.has(hook.id)) continue;
    const found = hook.host === 'claude' ? listed.get(claimed.get(hook.id) ?? hook.id) : undefined;
    if (found) listed.delete(found.id);
    const dealt = found !== undefined && dealtWith(found, hook.id, hook.overAt ?? hook.at);
    const agent = dealt ? settled(found) : found;
    let state = hook.event;
    let last: string = hook.event === 'ended' && hook.terminal ? 'moved to a terminal' : hook.event;
    let at = hook.at;
    let notification = hook.event === 'waiting' ? hook.notification : undefined;
    let turnAt = hook.turnAt ?? hook.at;
    if (agent) {
      // Answering a prompt or interrupting a turn fires no hook: a later status change shows it.
      const since = agents!.since.get(agent.id)!;
      const resumed = busyStatus(agent.status);
      const asking = agent.status === 'waiting' && state !== 'waiting';
      turnAt = Math.max(turnAt, agents!.turns?.get(agent.id) ?? 0);
      const interrupted = agent.status === 'idle' && (state === 'started' || state === 'working');
      // Restarted in the middle of a turn, which nothing goes on with.
      const cut = interrupted && hook.source === 'resume' && agents!.readAt > hook.at;
      // A subagent asked after the turn, and that prompt is gone. While it is open the agent shows as busy too, so a busy one counts
      // only if the prompt was seen in `asks` before. Not every prompt gets there.
      const answered = hook.overAt !== undefined && agents!.readAt > hook.at && !asks.has(hook.id)
        && (agent.status === 'idle' || resumed && (seen.get(hook.id) ?? 0) >= hook.at);
      // Its process begins before its hook line, so `since` never tells that it waits for its first message.
      const empty = interrupted && !hook.used && untitled(agent.name) && agents!.readAt > hook.at;
      if (gone(agent) && agents!.readAt >= hook.at) { state = 'ended'; notification = undefined; }
      else if (cut || empty) { state = 'finished'; last = agent.status; }
      else if (answered) { state = last = 'finished'; at = hook.overAt!; notification = undefined; }
      else if (since > hook.at && state !== 'ended' && (resumed || asking || interrupted)) {
        state = stateOf(agent.status); last = agent.status; at = since; notification = undefined;
      }
    } else if (hook.host === 'claude' && agents && agents.readAt > hook.at && state !== 'ended') {
      state = 'ended'; notification = undefined;
    }
    if (now - at > HIDE_AFTER && !agent) continue;
    // A read from before the last hook line says nothing about what came after it.
    const read = agents && agents.readAt > hook.at ? agents.readAt : undefined;
    const process = hook.host !== 'claude' || read === undefined ? undefined
      // A blocked one without a status has no process either. Its service can start it again, but not what it ran.
      : !agent || gone(agent) || agent.status === 'blocked' ? 'gone' : busyStatus(agent.status) ? 'busy' : agent.status === 'idle' ? 'idle' : undefined;
    const rested = (hook.event === 'finished' || hook.overAt !== undefined) && resting(agent);
    if (rested) at = hook.overAt ?? hook.at;
    add({ host: hook.host, id: hook.id, state, last, at, notification, name: agent?.name ?? hook.name },
      hook.cwd ?? agent?.cwd, { short: agent?.short, transcript: hook.transcript, terminal: hook.terminal, hooked: true, unused: !hook.used,
        nameless: hook.host === 'claude' && !agent && state !== 'ended',
        // A read from before the turn finished says nothing about the session being idle now.
        turnAt, confirmedIdle: agent?.status === 'idle' && agents!.readAt >= at,
        // `claude stop` ends a session with a hook line, which its service does not.
        rested, dealt, gone: agent?.status === 'blocked', blocked: agent?.blocked && state === 'finished' && read !== undefined && read - at >= SETTLE ? at : undefined,
        done: agent?.done && state === 'finished' && read !== undefined && read - at >= SETTLE,
        open: Boolean(agent?.short) && !hook.terminal && (state === 'finished' && process !== undefined || resting(agent)),
        asks: asks.get(hook.id),
        wait: state === 'ended' && !rested ? undefined : {
          turnAt, endedAt: state === 'finished' || rested ? at : undefined, interrupted: hook.event !== 'finished' && hook.overAt === undefined,
          launches: launches.get(hook.id), snapshot: hook.snapshot, bornAt: hook.bornAt,
          process: process && { status: process, readAt: read!, since: agent && agents!.since.get(agent.id) } } });
  }
  for (const found of listed.values()) {
    // Only reads of `claude agents` tell when it asked: since it began, unless a later request was seen.
    const dealt = stateOf(found.status) === 'finished' && dealtWith(found, found.id, Math.max(found.startedAt, agents!.renewed?.get(found.id) ?? 0));
    const agent = dealt ? settled(found) : found;
    const state = stateOf(agent.status);
    const at = agents!.since.get(agent.id)!;
    // A dismissed one stays known to Clean up, as before; `outdated` takes it off the page.
    if (state === 'ended' && !dealt && now - at > HIDE_AFTER) continue;
    add({ host: 'claude', id: agent.id, state, last: agent.status, at, name: agent.name }, agent.cwd,
      { ...agent, dealt, gone: agent.status === 'blocked', turnAt: agents!.turns?.get(agent.id) ?? agent.startedAt, confirmedIdle: agent.status === 'idle', blocked: agent.blocked && state === 'finished' ? agents!.asked?.get(agent.id) ?? agents!.readAt : undefined,
        // Whether an empty one was used is unknown, and Claude can't go on in one that was not. Its terminal can.
        open: Boolean(agent.short) && !untitled(agent.name) && (state === 'finished' || resting(agent)), asks: asks.get(agent.id),
        // Without a hook line its transcript is not known.
        wait: state === 'finished' ? { turnAt: at, endedAt: at } : undefined });
  }
  const kept = oneRowPerAgent(rows, places);
  offerResume(kept);
  return kept.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || b.at - a.at);
}

/** A hook line whose session ID `claude agents` does not list belongs to the one listed agent in its folder, if both are alone there. */
function sameFolder(hooks: HookSession[], listed: Map<string, Agent>) {
  const claimed = new Map<string, string>();
  const unmatched = hooks.filter(hook => hook.host === 'claude' && hook.cwd && !listed.has(hook.id));
  for (const hook of unmatched) {
    const agents = [...listed.values()].filter(agent => agent.cwd === hook.cwd);
    const hooked = unmatched.filter(other => other.cwd === hook.cwd);
    if (agents.length === 1 && hooked.length === 1 && !hooks.some(other => other.host === 'claude' && other.id === agents[0].id)) {
      claimed.set(hook.id, agents[0].id);
    }
  }
  return claimed;
}

/** The listed Claude agent of a session, also when its hook lines carry another ID. */
function agentsOf(hooks: HookSession[], agents: Agent[] = []) {
  const listed = new Map(agents.map(agent => [agent.id, agent]));
  const claimed = sameFolder(hooks, listed);
  return (session: string) => listed.get(claimed.get(session) ?? session);
}

/**
 * Sessions of one named agent (`<repo>-<issue>`, same host) are one row: the newest. Older ones stay only while they
 * still need the owner or a terminal holds them, and a session that may still run is never hidden. What a blocked one
 * without running work needed is up to the newer one.
 */
function oneRowPerAgent(rows: Session[], places: Place[]) {
  const key = (row: Session) => {
    const repo = places.find(place => place.repo.folder === row.repo)?.repo.name;
    return repo && row.issue && row.name === `${repo}-${row.issue}` ? `${row.host}|${row.repo}|${row.issue}` : undefined;
  };
  const newest = new Map<string, Session>();
  for (const row of rows) {
    const id = key(row);
    if (id && (!newest.has(id) || row.at > newest.get(id)!.at)) newest.set(id, row);
  }
  return rows.filter(row => {
    const id = key(row);
    return !id || newest.get(id) === row || row.group === 'needs-input' && row.phase !== 'blocked' || row.terminal
      || row.state !== 'ended' && (row.group === 'working' || row.phase === 'blocked' && row.state === 'working');
  });
}

function classify(session: Session, place: Place | undefined, notes: FlowNote[], turnAt: number, confirmedIdle: boolean, rested = false,
  blocked?: number, dealt = false) {
  // What it waited on when it asked went with its request.
  if (dealt && session.waits?.state === 'stalled') { delete session.waits; delete session.work; }
  if (session.state === 'ended' && !rested) return;
  const number = session.issue;
  const issue = place?.issues?.find(item => item.number === number);
  const repo = place && slug(place.repo);
  const url = repo && `https://${repo}/issues/${number}`;
  const pr = place?.prs?.find(item => item.closes.some(close => close.toLowerCase() === url) ||
    (number && !item.fork && item.branch.startsWith(`issue/${number}-`)));
  if (pr) session.pr = pr.number;
  const fresh = place?.fetchedAt !== undefined && place.fetchedAt >= turnAt && !place.stale;
  const mergedAt = number === undefined ? undefined : place?.merged?.get(number);
  // The step after a merge is often the owner's, so what a blocked agent needs outlasts a merge or close from before it asked.
  const over = blocked ?? turnAt;
  const done = number !== undefined && ((fresh && place?.issues && !issue && blocked === undefined) ||
    mergedAt !== undefined && mergedAt >= over && !pr);
  const closed = number === undefined || pr ? undefined : place?.closed?.get(number);
  // A session that began a turn after the pull request closed is working on something else.
  if (closed && closed.at >= over) {
    session.phase = 'pr-closed'; session.group = 'completed'; session.closedPr = { number: closed.pr, merged: closed.merged, branch: closed.branch };
    return;
  }
  if (done) { session.phase = 'done'; session.group = 'completed'; return; }
  if (session.state === 'waiting') return;
  // Mockups wait for the owner however long that takes; anything else a rested session was doing is over.
  const { waits, work } = session;
  // A wake-up starts a new turn, while the reviewer of an earlier one goes on.
  const current = (note: FlowNote) => note.at >= turnAt || note.kind !== 'mockups' && reviewing(note);
  /**
   * Whether its reviewer is at work or just handing over: a subagent started since, and one that is called so if there is any.
   * The call can be a moment older than the note, when the agent makes both at once. Without a start nothing speaks against it.
   */
  const reviewing = (note: FlowNote) => {
    const since = work?.filter(item => item.kind === 'subagent' && (item.startedAt ?? note.at) >= note.at - NOTE_SLACK) ?? [];
    const named = since.filter(item => /review/i.test(item.type ?? ''));
    return (named.length ? named : since).some(item => item.state === 'running' || waits?.state === 'waking' && waits.on?.id === item.id);
  };
  const phase = notes.filter(note => note.repo === repo && note.number === number && current(note) &&
    (rested ? ['mockups'] : ['plan-review', 'code-review', 'mockups']).includes(note.kind))
    .sort((a, b) => b.at - a.at)[0];
  if (phase?.kind === 'mockups') {
    const mockup = number === undefined ? undefined : place?.mockups?.get(number);
    if (!mockup || mockup.at >= turnAt - 1000 && !mockup.answered) {
      session.phase = 'mockups'; session.group = 'needs-input'; session.mockupsUrl = mockup?.url; return;
    }
  }
  // Also while something it launched still runs, such as a server the owner is to look at.
  if (blocked !== undefined && session.state !== 'ended') { session.phase = 'blocked'; session.group = 'needs-input'; return; }
  if (waits?.state === 'stalled') {
    session.phase = 'stalled';
    // `offerResume` decides about one whose process ended.
    if (!rested) session.group = 'needs-input';
    return;
  }
  if (rested) return;
  // In a turn the note is enough. After it the reviewer must still run, as far as it is known what runs.
  const told = waits && waits.state !== 'unknown' && !(waits.state === 'running' && !waits.on);
  if ((phase?.kind === 'plan-review' || phase?.kind === 'code-review') && (!told || reviewing(phase))) {
    session.phase = phase.kind; session.group = 'working'; return;
  }
  if (session.state === 'started' || session.state === 'working') {
    const began = (start: CiStart | ConflictStart) => start.issue === number && turnAt >= start.at && turnAt <= start.at + FIX_WINDOW;
    const fixing = place?.resolves?.some(began) ? 'fixing-conflict' as const : place?.fixes?.some(began) ? 'fixing-ci' as const : undefined;
    if (fixing) { session.phase = fixing; session.group = 'working'; return; }
  }
  if (waits?.state === 'running' || waits?.state === 'waking') return;
  if (pr) { session.phase = 'pr-open'; session.group = 'review'; return; }
  if (session.limited) { session.phase = 'unknown'; session.group = 'review'; return; }
  if (session.state === 'finished') {
    session.phase = 'idle';
    session.resume = Boolean(!dealt && confirmedIdle && fresh && issue && session.actions?.includes('terminal') && !waits?.scheduled);
  }
}

/** An issue asks to be resumed once, by its newest idle session, and only while no other one has it in hand. */
function offerResume(rows: Session[]) {
  // Work was lost with the agent's process. It matters while its session can go on and no other took the issue over.
  for (const row of rows) {
    if (row.phase !== 'stalled' || row.state !== 'ended') continue;
    // A session this dashboard does not follow never tells its end, so only a later sign of it counts.
    const others = rows.some(other => other !== row && row.issue !== undefined && other.repo === row.repo && other.issue === row.issue
      && (other.state !== 'ended' && !other.limited || other.at > row.at));
    if (row.replies && row.unfinished && !others) row.group = 'needs-input';
    else { delete row.phase; delete row.waits; delete row.work; }
  }
  const issues = Map.groupBy(rows.filter(row => row.repo && row.issue), row => `${row.repo}#${row.issue}`);
  for (const sessions of issues.values()) {
    const held = sessions.some(row => !row.limited && row.phase !== 'done' && (['started', 'working', 'waiting'].includes(row.state)
      || ['plan-review', 'code-review', 'mockups', 'blocked', 'fixing-ci', 'fixing-conflict'].includes(row.phase ?? '')));
    const [offered] = held ? [] : sessions.filter(row => row.resume).sort((a, b) => b.at - a.at);
    for (const row of sessions) if (row.resume) row.resume = row === offered;
    if (offered) offered.group = 'needs-input';
  }
}

export class Sessions {
  private readonly watch: SessionsWatch;
  private readonly agents: ReturnType<typeof claudeAgents>;
  private readonly now: () => number;
  private readonly threads: () => LiveThread[];
  private rows: Session[] = [];
  private dismissed?: Pick<Dismissed, 'holds'>;
  readonly asks: Asks;
  private readonly messages = new Messages();
  private readonly launches = new Launches();

  constructor(directory: string, announce: (cwd: string) => void, now = Date.now,
    agents = claudeAgents(directory, now), threads: () => LiveThread[] = () => []) {
    this.watch = new SessionsWatch(join(directory, 'events', 'sessions'), session => {
      if (session.cwd && (session.event === 'finished' || session.event === 'waiting')) announce(session.cwd);
    });
    this.agents = agents;
    this.asks = new Asks(directory, now);
    this.threads = threads;
    this.now = now;
  }

  async start() {
    await this.watch.reconcile().catch(() => {});
    void this.agents.update();
  }

  /** `cleared` remembers the sessions that left with their issue: only `claude agents` tells the issue, and it can stop listing them. */
  async list(places: Place[], notes: FlowNote[] = [], cleared?: Pick<Dismissed, 'since' | 'add' | 'holds'>): Promise<Session[]> {
    this.dismissed = cleared ?? this.dismissed;
    await this.watch.reconcile().catch(() => {});
    // The command can take seconds; this list uses the last answer and the next one the new.
    void this.agents.update();
    this.rows = await this.merged(places, notes);
    const now = this.now();
    const why = new Map(this.rows.map(row => [row, outdated(row, places, now)]));
    // Clean up and actions still know the hidden ones.
    const rows = this.rows.filter(row => !why.get(row) && !hidden(row, cleared));
    const left = this.rows.filter(row => why.get(row) === 'finished' && cleared?.since(sessionItem(row), row.at) === false).map(sessionItem);
    if (left.length) await cleared!.add(...left).catch((error: Error) => console.error('Dashboard dismissed items:', error.message));
    const paths = new Map(rows.flatMap(row => {
      // Whether it ends with a question also decides if a complete agent is stopped.
      const path = row.replies || row.state === 'finished' ? this.target(row.host, row.id)?.transcript : undefined;
      return path ? [[row, path] as const] : [];
    }));
    const said = await this.messages.read([...paths.values()]);
    for (const [row, path] of paths) row.message = said.get(path);
    return rows;
  }

  private async merged(places: Place[], notes: FlowNote[]) {
    const agents = this.agents.current();
    const hooks = this.watch.sessions();
    const asks = await this.asks.read(promptOver(hooks, agents));
    const agentOf = agentsOf(hooks, agents?.rows);
    // Only sessions that can still wait for something, so that old transcripts are not read.
    const paths = new Map(hooks.flatMap(hook => {
      const agent = agentOf(hook.id);
      if (!agent || !hook.transcript || hook.host !== 'claude' || hook.event === 'ended') return [];
      return !gone(agent) || resting(agent) && hook.snapshot?.tasks?.length ? [[hook.id, hook.transcript] as const] : [];
    }));
    const read = await this.launches.read([...paths.values()]);
    const launches = new Map([...paths].flatMap(([id, path]) => { const found = read.get(path); return found ? [[id, found] as const] : []; }));
    return merge(hooks, agents, places, this.now(), this.threads(), notes, asks, launches, this.asks.seen, this.dismissed);
  }

  /** The sessions as their hook lines tell them. */
  recorded() { return this.watch.sessions(); }

  /** Reads `claude agents` now, after an agent was started or stopped. */
  reread() { return this.agents.update(true); }

  /** Reads `claude agents` now and tells where each session works. */
  async presence(places: Place[], notes: FlowNote[] = []): Promise<Presence> {
    const started = this.now();
    await this.agents.update(true);
    await this.watch.reconcile().catch(() => {});
    const agents = this.agents.current();
    const hooks = this.watch.sessions();
    this.rows = await this.merged(places, notes);
    return presence(this.rows, hooks, agents?.rows ?? [], this.threads(), Boolean(agents && agents.readAt >= started));
  }

  /** As `presence`, from the last `list()` and without reading anything. */
  known(): Presence {
    const agents = this.agents.current();
    return presence(this.rows, this.watch.sessions(), agents?.rows ?? [], this.threads(), Boolean(agents));
  }

  row(host: SessionHost, id: string) { return this.rows.find(item => item.host === host && item.id === id); }

  /** What an action on a session of the last `list()` needs. */
  target(host: SessionHost, id: string): Target | undefined {
    const row = this.row(host, id);
    if (!row) return;
    const hooks = this.watch.sessions();
    const hook = hooks.find(item => item.host === host && item.id === id);
    const agent = host === 'claude' ? agentsOf(hooks, this.agents.current()?.rows)(id) : undefined;
    const thread = host === 'codex' ? this.threads().find(item => item.id === id) : undefined;
    return { actions: row.actions ?? [], short: agent?.short, cwd: thread?.cwd ?? hook?.cwd ?? agent?.cwd,
      transcript: thread?.transcript ?? hook?.transcript, name: row.name };
  }

  /** Whether a repository folder or a CLI had a session working at the last `list()`, run on each scan. */
  working({ repo, host }: { repo?: string; host?: SessionHost } = {}): boolean {
    return this.rows.some(row => (row.group === 'working' || row.state === 'working' || row.state === 'started' || hasWork(row)) &&
      (repo === undefined || row.repo === repo) && (host === undefined || row.host === host));
  }

  close() { this.watch.close(); }
}
