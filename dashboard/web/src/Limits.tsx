import { useContext } from 'react';
import { follow } from './follow';
import { startLimits, usageForStart } from '../../startLimits';
import { hostNames } from './host';
import { ViewContext } from './phone';
import type { LimitWindow, SessionHost, ToolLimits, ToolsState, UsageState } from './state';
import { resetText, unread } from './Usage';

/** Claude's limits are only saved while a terminal session draws its status line, so a reading can be old. */
const OLD = 15 * 60_000;

export function startReading(usage: UsageState | undefined, host: SessionHost, now: number) {
  const tool = usage?.limits.find(item => item.id === host);
  return usageForStart(tool, usage?.startLimits ?? startLimits(), now, usage?.reading?.includes(host));
}

/** This advice never adds a confirmation or disables an individual start. */
export function StartUsage({ usage, host, now }: { usage?: UsageState; host: SessionHost; now: number }) {
  const { windows, hold } = startReading(usage, host, now);
  if (!windows.length) return null;
  const summary = windows.map(({ label, used, threshold }) =>
    `${label} ${used}% used${used > threshold ? ` (above ${threshold}%)` : ''}`).join(' · ');
  return <span className={hold ? 'asking' : 'muted'}>{hostNames[host]} {summary}</span>;
}

function age(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}
export const ageText = (ms: number) => `read ${age(ms)} ago`;

function Window({ item, now }: { item: LimitWindow; now: number }) {
  const reset = resetText(item, now);
  return <span>{item.label} <strong>{item.remaining}%</strong> left{reset && <span className="muted"> · {reset}</span>}
    {now - item.readAt > OLD && <span className="muted"> · {ageText(now - item.readAt)}</span>}</span>;
}

/** What each enabled CLI has left, beside the choice of which one to start. */
export function Limits({ usage, tools, now, hash, onGo }: {
  usage?: UsageState; tools?: ToolsState; now: number; hash: string; onGo: (path: string) => void;
}) {
  const read = (usage?.limits ?? []).filter(tool => tool.state !== 'off' && tool.state !== 'missing');
  const { narrow } = useContext(ViewContext);
  // A CLI that is on but was not read yet is not in `usage`.
  const pending = (tools?.rows ?? []).filter(row => row.state === 'on' && !usage?.limits.some(tool => tool.id === row.id));
  if (!read.length && !pending.length) return null;
  const name = (tool: Pick<ToolLimits, 'id' | 'name'>) =>
    <span className={`tool ${tool.id}`}>{tool.id === 'antigravity' ? tool.name : hostNames[tool.id]}</span>;
  return <a className="limits-line" href={'/usage' + hash} title="Open Usage" aria-label="Limits left, open Usage" onClick={event => follow(event, '/usage' + hash, onGo)}>
    {read.map(tool => <span key={tool.id} className="limits-tool">{name(tool)}
      {tool.state === 'error' ? <span className="failing">Could not read the limits: {tool.message}</span>
        : tool.state === 'none' ? <span className="muted">{unread.none}</span>
          : narrow ? <span>{tool.windows.map((item, index) => <span key={item.id}>{index > 0 && ' · '}{item.label} <strong>{item.remaining}%</strong></span>)} left{tool.windows.some(item => now - item.readAt > OLD) && <span className="muted"> · {age(now - Math.min(...tool.windows.map(item => item.readAt)))} old</span>}</span>
            : tool.windows.map(item => <Window key={item.id} item={item} now={now} />)}</span>)}
    {pending.map(row => <span key={row.id} className="limits-tool">{name(row)}<span className="muted">Reading the limits…</span></span>)}
  </a>;
}
