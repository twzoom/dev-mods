import { follow } from './follow';
import { startLimits, usageForStart } from '../../startLimits';
import { hostNames } from './host';
import type { AutoPick, SessionHost, ToolLimits, ToolsState, UsageState } from './state';
import { age, OLD, resets, shownTools, unread } from './Usage';

export function startReading(usage: UsageState | undefined, host: SessionHost, now: number) {
  const tool = usage?.limits.find(item => item.id === host);
  return usageForStart(tool, usage?.startLimits ?? startLimits(), now, usage?.reading?.includes(host));
}

/** This advice never adds a confirmation or disables an individual start. */
export function StartUsage({ usage, host, now }: { usage?: UsageState; host: SessionHost; now: number }) {
  const { windows, hold } = startReading(usage, host, now);
  if (!windows.length) return null;
  const unknown = usage?.limits.find(item => item.id === host)?.unknown ?? [];
  const summary = [...windows.map(({ label, used, threshold }) =>
    `${label} ${used}% used${used > threshold ? ` (above ${threshold}%)` : ''}`), ...unknown.map(label => `${label} unknown`)].join(' · ');
  return <span className={hold ? 'asking' : 'muted'}>{hostNames[host]} {summary}</span>;
}

const DAY = 24 * 60 * 60_000;
/** Windows with less left than this name their reset. */
const SHORT = 25;

/** The time of a reset, with its day when that is not within a day. */
export const resetTime = (at: number, now: number) => new Date(at).toLocaleString(undefined,
  { ...at - now >= DAY && { weekday: 'short' }, hour: 'numeric', minute: '2-digit' });

/** Why Auto picks this CLI, for the title of a button. */
export function autoText({ host, why, rooms, low }: AutoPick, now: number) {
  if (low) {
    const all = rooms.length === 1 ? 'low' : rooms.length === 2 ? 'both low' : 'all low';
    return low.host && low.resetsAt !== undefined ? `${all}; ${hostNames[low.host]} resets first at ${resetTime(low.resetsAt, now)}` : all;
  }
  if (why === 'unknown') return 'no recent limits, so your last choice';
  if (why === 'known') return `only ${hostNames[host]}'s limits are known`;
  const left = rooms.flatMap(room => room.left === undefined ? [] : [`${hostNames[room.host]} ${room.left}%`]).join(', ');
  const soon = rooms.find(room => room.host === host)?.soon?.[0];
  return `${why === 'near' ? 'about the same room, so your last choice' : why === 'only' ? 'the only one that can start now' : 'most room'}${left && ` (${left} left)`}`
    + (soon ? `; its ${soon.label} limit resets at ${resetTime(soon.resetsAt!, now)}` : '');
}

/** The agent on a button while Auto is on, as " · Codex". */
export const autoLabel = (pick?: AutoPick) => pick ? ` · ${hostNames[pick.host]}${pick.low ? ' · low' : ''}` : '';
export const autoTitle = (pick: AutoPick | undefined, now: number) => pick ? ` Auto: ${autoText(pick, now)}.` : '';

/** What each CLI that can start agents has left, to choose between them. */
export function StartLimits({ usage, hosts, now }: { usage?: UsageState; hosts: SessionHost[]; now: number }) {
  if (!usage || !hosts.length) return null;
  return <div className="start-limits" role="group" aria-label="Limits left">{hosts.map(id => {
    const tool = usage.limits.find(item => item.id === id);
    const windows = tool?.windows ?? [];
    const read = Math.min(...windows.map(item => item.readAt));
    const title = windows.map(item => `${item.label}: ${resets(item, now)}`).join('\n');
    return <span key={id} title={title || undefined}><span className={`tool ${id}`}>{hostNames[id]}</span>{' '}
      {windows.length ? windows.map((item, index) => <span key={item.id}>{index > 0 && ' · '}{index ? item.label.toLowerCase() : item.label}{' '}
        <strong>{item.remaining}%</strong> left{item.remaining < SHORT && item.resetsAt !== undefined && item.resetsAt > now && `, resets ${resetTime(item.resetsAt, now)}`}</span>)
        : <span className="muted">{usage.reading?.includes(id) || !tool ? 'Reading the limits…' : tool.state === 'none' ? unread.none : 'limits unknown'}</span>}
      {windows.length > 0 && tool?.unknown?.map(label => <span key={label} className="muted"> · {label.toLowerCase()} unknown</span>)}
      {windows.length > 0 && (tool?.state === 'error' || now - read > OLD) && <span className="muted"> · read {age(now - read)} ago</span>}</span>;
  })}</div>;
}

/** What each enabled CLI has left, on one line per CLI. A phone shows it below the solar scene. */
export function Limits({ usage, tools, now, hash, onGo }: {
  usage?: UsageState; tools?: ToolsState; now: number; hash: string; onGo: (path: string) => void;
}) {
  const { read, pending } = shownTools(usage, tools);
  if (!read.length && !pending.length) return null;
  const name = (tool: Pick<ToolLimits, 'id' | 'name'>) =>
    <span className={`tool ${tool.id}`}>{tool.id === 'antigravity' ? tool.name : hostNames[tool.id]}</span>;
  return <a className="limits-line" href={'/usage' + hash} title="Open Usage" aria-label="Limits left, open Usage" onClick={event => follow(event, '/usage' + hash, onGo)}>
    {read.map(tool => <span key={tool.id} className="limits-tool">{name(tool)}
      {tool.windows.length > 0 && <span>{tool.windows.map((item, index) => <span key={item.id}>{index > 0 && ' · '}{item.label} <strong>{item.remaining}%</strong></span>)} left
        {tool.unknown?.map(label => <span key={label} className="muted"> · {label} unknown</span>)}
        {(tool.state === 'error' || tool.windows.some(item => now - item.readAt > OLD)) && <span className="muted"> · {age(now - Math.min(...tool.windows.map(item => item.readAt)))} old</span>}</span>}
      {tool.state === 'error' && <span className="failing">Could not read the limits: {tool.message}</span>}
      {tool.state === 'none' && <span className="muted">{unread.none}</span>}</span>)}
    {pending.map(row => <span key={row.id} className="limits-tool">{name(row)}<span className="muted">Reading the limits…</span></span>)}
  </a>;
}
