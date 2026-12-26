import { follow } from './follow';
import { startLimits, usageForStart } from '../../startLimits';
import { hostNames } from './host';
import type { SessionHost, ToolLimits, ToolsState, UsageState } from './state';
import { age, OLD, shownTools, unread } from './Usage';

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
      {tool.state === 'error' ? <span className="failing">Could not read the limits: {tool.message}</span>
        : tool.state === 'none' ? <span className="muted">{unread.none}</span>
          : <span>{tool.windows.map((item, index) => <span key={item.id}>{index > 0 && ' · '}{item.label} <strong>{item.remaining}%</strong></span>)} left{tool.windows.some(item => now - item.readAt > OLD) && <span className="muted"> · {age(now - Math.min(...tool.windows.map(item => item.readAt)))} old</span>}</span>}</span>)}
    {pending.map(row => <span key={row.id} className="limits-tool">{name(row)}<span className="muted">Reading the limits…</span></span>)}
  </a>;
}
