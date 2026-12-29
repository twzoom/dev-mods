/** The one rule behind Auto, for the page and the batches: start the CLI with the most room. No I/O and no model call. */
import { usageForStart } from './startLimits.ts';
import type { AutoPick, LimitWindow, Room, SessionHost, StartLimits, ToolLimits } from './types.ts';

const MINUTE = 60_000;
/** A window that resets this soon counts as full. */
const SOON = 30 * MINUTE;
/** An older reading counts as unknown. */
export const STALE = 15 * MINUTE;
/** Rooms this close are a tie, in points. */
const NEAR = 5;
const LOW = 10;

const full = ({ resetsAt, resetSinceReading }: LimitWindow, now: number) =>
  resetSinceReading === true || (resetsAt !== undefined && resetsAt <= now + SOON);

/** With a window that was not reported, nobody knows how much is left. */
const isKnown = (tool: ToolLimits | undefined, now: number) =>
  Boolean(tool?.windows.length) && !tool!.unknown?.length && tool!.windows.every(({ readAt }) => now - readAt <= STALE);

/** The lowest percent left across a CLI's windows. Without a recent reading there is no `left`. */
function roomOf(host: SessionHost, tool: ToolLimits | undefined, now: number): Room {
  if (!tool || !isKnown(tool, now)) return { host };
  const { windows } = tool;
  const left = (item: LimitWindow) => full(item, now) ? 100 : item.remaining;
  const window = windows.reduce((lowest, item) => left(item) < left(lowest) ? item : lowest);
  // Only a reset that is still to come explains a pick.
  const soon = windows.filter(item => full(item, now) && item.resetsAt !== undefined && item.resetsAt > now);
  return { host, left: left(window), resetsAt: window.resetsAt, ...soon.length && { soon } };
}

type Choice = {
  limits: ToolLimits[];
  /** The CLIs that are on and can start agents. */
  hosts: SessionHost[];
  /** The owner's last manual choice, which settles a near tie. */
  preferred: SessionHost; now: number;
};

export function pickHost({ limits, hosts, preferred, now }: Choice): AutoPick | undefined {
  if (!hosts.length) return;
  const rooms = hosts.map(host => roomOf(host, limits.find(tool => tool.id === host), now));
  const known = rooms.filter((room): room is Room & { left: number } => room.left !== undefined);
  if (!known.length && hosts.length > 1) return { host: hosts.includes(preferred) ? preferred : hosts[0], why: 'unknown', rooms };
  if (!known.length) return { host: hosts[0], why: 'only', rooms };
  const best = known.reduce((most, room) => room.left > most.left ? room : most);
  const near = known.filter(room => Math.round((best.left - room.left) * 10) <= NEAR * 10);
  const kept = near.length > 1 ? near.find(room => room.host === preferred) : undefined;
  const pick: AutoPick = { host: (kept ?? best).host, rooms,
    why: hosts.length === 1 ? 'only' : known.length === 1 ? 'known' : kept ? 'near' : 'most' };
  if (known.length === rooms.length && known.every(({ left }) => left < LOW)) {
    const [first] = known.filter(({ resetsAt }) => resetsAt !== undefined).sort((a, b) => a.resetsAt! - b.resetsAt!);
    pick.low = first ? { host: first.host, resetsAt: first.resetsAt! } : {};
  }
  return pick;
}

/**
 * The same rule for a batch, which holds a CLI over its threshold: one that may start now goes before one that has to wait.
 * A CLI with unknown limits still counts only when none is known.
 */
export function pickForBatch(choice: Choice, thresholds: StartLimits) {
  const { limits, now } = choice;
  const toolOf = (host: SessionHost) => limits.find(tool => tool.id === host);
  const known = choice.hosts.filter(host => isKnown(toolOf(host), now));
  const hosts = known.length ? known : choice.hosts;
  const free = hosts.filter(host => !usageForStart(toolOf(host), thresholds, now).hold);
  return pickHost({ ...choice, hosts: free.length ? free : hosts });
}
