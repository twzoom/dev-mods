/** Decides what an agent waits for: work it launched that still runs, or that is over without a new turn, or nothing. */
import type { AgentWork, Launch, Session, Waits } from './types.ts';

/**
 * How long after the end of its work an agent may take to go on. Claude Code starts the next turn within seconds nearly
 * always, and `claude agents` is read only every 15 seconds.
 */
export const GRACE = 60_000;
/** A subagent that wrote nothing for this long is marked. One command it waits for can take ten minutes. */
export const QUIET = 15 * 60_000;
/** Claude Code says up to a second after a turn that the agent needs the owner. An answer from before this says nothing about it. */
export const SETTLE = 5000;
/** The end of a turn is recorded a moment after it was taken, so work can end in between. */
const LATE = 5000;

export type Snapshot = { at: number; tasks?: { id: string; type?: string }[]; crons?: number };
export type WaitInput = {
  now: number;
  /** When the current or last turn began. */
  turnAt: number;
  /** When the last turn ended. In a turn, or while it waits for the owner, there is none. */
  endedAt?: number;
  /** The turn was interrupted, so nothing was going to follow. */
  interrupted?: boolean;
  /** `undefined` when they can't be read. */
  launches?: Launch[];
  /** The launches are a full account by themselves, as Codex reports every start and end. */
  complete?: boolean;
  /** What the host said was running when the turn ended. */
  snapshot?: Snapshot;
  /** When the session's process began. What an earlier one launched is over. */
  bornAt?: number;
  /** What `claude agents` said about the session at `readAt`, after its last hook line. */
  process?: { status: 'busy' | 'idle' | 'gone'; readAt: number;
    /** The earliest moment that status can have begun. */
    since?: number };
};

type Item = AgentWork & { startedAt?: number; background: boolean };

const kindOf = (type?: string): AgentWork['kind'] => type === 'shell' ? 'command' : type === 'subagent' ? 'subagent' : 'other';
const typeOf = (type?: string) => type === 'shell' || type === 'subagent' ? undefined : type;

function items({ launches = [], snapshot, bornAt = 0, process, endedAt, now }: WaitInput): Item[] {
  const tasks = new Map(snapshot?.tasks?.map(task => [task.id, task]));
  const found = launches.map((launch): Item => {
    const { id, toolUseId, kind, type, description, startedAt, activeAt } = launch;
    const task = id === undefined ? undefined : tasks.get(id);
    if (id !== undefined) tasks.delete(id);
    const item: Item = { id: id ?? toolUseId, kind, type, description, startedAt, state: 'running', background: Boolean(task) };
    // Only its end was told, so the host's word for it says the most.
    if (launch.endOnly) Object.assign(item, { kind: kindOf(task?.type), type: typeOf(task?.type), startedAt: undefined });
    // The host saw it running after this end, so it was started again in a way the transcript does not tell.
    const stale = task && launch.endedAt !== undefined && launch.endedAt < snapshot!.at - LATE;
    if (launch.endedAt !== undefined && !stale) return { ...item, state: launch.result ?? 'unknown', endedAt: launch.endedAt };
    if (startedAt < bornAt && !(task && snapshot!.at >= bornAt)) return { ...item, state: 'stopped', endedAt: bornAt };
    // The host did not name it when a later turn ended: it ended unseen.
    if (snapshot?.tasks && !task && startedAt <= snapshot.at) return { ...item, state: 'unknown' };
    if (activeAt !== undefined && now - activeAt > QUIET) item.quietSince = activeAt;
    // It wrote something after the read that would call it over.
    if (activeAt !== undefined && process && activeAt > process.readAt) return { ...item, state: 'running' };
    return over(item, process, endedAt);
  });
  for (const { id, type } of tasks.values()) {
    const item: Item = { id, kind: kindOf(type), type: typeOf(type), state: 'running', background: true };
    found.push(snapshot!.at < bornAt ? { ...item, state: 'stopped', endedAt: bornAt } : over(item, process, endedAt));
  }
  return found;
}

/** `claude agents` lists a session as busy while its subagents and commands run. Of other kinds that is not known. */
function over(item: Item, process: WaitInput['process'], endedAt?: number): Item {
  if (!process || (item.startedAt ?? 0) > process.readAt) return item;
  const ended = process.status === 'gone' || process.status === 'idle' && endedAt !== undefined && item.kind !== 'other';
  return ended ? { ...item, state: 'stopped', quietSince: undefined } : item;
}

export function waitOf(input: WaitInput): { work: AgentWork[]; waits?: Waits } {
  const { now, turnAt, endedAt, snapshot, launches, process } = input;
  const all = items(input).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  const running = all.filter(item => item.state === 'running');
  /** Still running when the turn ended, and over now. */
  const awaited = endedAt === undefined || input.interrupted ? [] : all.filter(item => item.state !== 'running'
    && (item.background || (item.startedAt ?? 0) <= endedAt && item.endedAt !== undefined && item.endedAt > endedAt));
  const listed = all.filter(item => item.state !== 'running' && item.kind === 'subagent'
    && ((item.startedAt ?? 0) >= turnAt || awaited.includes(item)));
  const plain = ({ background: _, ...item }: Item): AgentWork => item;
  const work = [...running, ...listed].map(plain);
  if (endedAt === undefined) return { work };
  const waits = (): Waits => {
    if (running.length) {
      const [on, ...more] = running;
      return { state: 'running', on: plain(on), ...more.length && { more: more.length }, since: on.startedAt ?? endedAt };
    }
    // Something runs that nobody named. It is not idle, and nothing is lost.
    if (process?.status === 'busy') return { state: 'running', since: endedAt };
    const scheduled = (snapshot?.crons ?? 0) > 0 && process?.status !== 'gone' && { scheduled: true as const };
    const last = awaited.sort((a, b) => (a.endedAt ?? endedAt) - (b.endedAt ?? endedAt)).at(-1);
    if (last && !scheduled) {
      // Without a time, it ended no earlier than the agent can have gone idle.
      const since = last.endedAt ?? Math.max(endedAt, process?.since ?? 0);
      // Nothing wakes an agent whose process is gone.
      return { state: now - since < GRACE && process?.status !== 'gone' ? 'waking' : 'stalled', on: plain(last), since };
    }
    const known = launches !== undefined && (input.complete || snapshot?.tasks !== undefined || process?.status === 'idle');
    return { state: known ? 'none' : 'unknown', since: endedAt, ...scheduled };
  };
  return { work, waits: waits() };
}

/** Whether its turn goes on while it asks, or something it launched still runs or is just handing over, so that nothing may cut it off. */
export const hasWork = (session: Pick<Session, 'work' | 'waits' | 'works'>) => session.works === true || session.waits?.state === 'running' || session.waits?.state === 'waking'
  || (session.work?.some(item => item.state === 'running') ?? false);
