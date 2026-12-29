import { useContext } from 'react';
import { STALE } from '../../auto';
import { follow } from './follow';
import { Header, type Status } from './Header';
import { ViewContext } from './phone';
import { hostNames } from './host';
import type { Budgets, IssueTokens, LimitWindow, RepoTokens, ToolLimits, ToolsState, UsageState } from './state';

/** A CLI that can't be asked keeps its last reading, so one can be old. */
export const OLD = STALE;
export function age(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}

const when = (at: number) =>
  new Date(at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });

/** Time until a reset: days and hours for a window of days, else hours and minutes. */
export function countdown(ms: number, days: boolean) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  if (days || hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

export function resets({ minutes = 0, resetsAt, resetSinceReading }: LimitWindow, now: number) {
  if (resetsAt === undefined) return 'reset time unknown';
  if (resetSinceReading) return `reset ${when(resetsAt)}`;
  return `resets in ${countdown(resetsAt - now, minutes >= 1440)} · ${when(resetsAt)}`;
}

/** When a limit is full again. A 5-hour window that was reset needs no line about when it was. */
export const resetText = (item: LimitWindow, now: number) =>
  item.resetSinceReading && item.minutes !== undefined && item.minutes <= 300 ? undefined : resets(item, now);

export const unread: Record<Exclude<ToolLimits['state'], 'ok' | 'error'>, string> = {
  missing: 'Not installed', off: 'Turned off in settings', none: 'No limits reported',
};

function Limit({ tool, item, now }: { tool: ToolLimits; item: LimitWindow; now: number }) {
  const details = [resetText(item, now), (tool.state === 'error' || now - item.readAt > OLD) && `read ${age(now - item.readAt)} ago`].filter(Boolean).join(' · ');
  return <li className="limit">
    <span className="label">{item.label}</span>
    <span className="left"><strong>{item.remaining}%</strong> left</span>
    <div className="bar" role="meter" aria-label={`${tool.name} ${item.label}`} aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={item.remaining}><i className={tool.id} style={{ width: `${item.remaining}%` }} /></div>
    {details && <span className="details muted">{details}</span>}
  </li>;
}

function Tool({ tool, now }: { tool: ToolLimits; now: number }) {
  return <section className="section" aria-label={tool.name}>
    <div className="section-head"><h2 className={`tool ${tool.id}`}>{tool.name}</h2></div>
    {tool.windows.length > 0 && <ul className="limits">{tool.windows.map(item =>
      <Limit tool={tool} item={item} now={now} key={item.id} />)}
      {tool.unknown?.map(label => <li className="limit" key={label}>
        <span className="label">{label}</span><span className="left muted">unknown</span><span className="details muted">Not reported</span></li>)}</ul>}
    {tool.state === 'error' && <p className="note failing">{tool.message}</p>}
    {tool.state !== 'ok' && tool.state !== 'error' && <p className="note muted">{unread[tool.state]}</p>}
  </section>;
}

/** The CLIs to show beside a choice of which one to start: those with a reading, and those that are on but not read yet. */
export function shownTools(usage?: UsageState, tools?: ToolsState) {
  return {
    read: (usage?.limits ?? []).filter(tool => tool.state !== 'off' && tool.state !== 'missing'),
    pending: (tools?.rows ?? []).filter(row => row.state === 'on' && !usage?.limits.some(tool => tool.id === row.id)),
  };
}

/** The same bars at the top of Home, one column per CLI that is on. */
export function Meters({ usage, tools, now, hash, onGo }: {
  usage?: UsageState; tools?: ToolsState; now: number; hash: string; onGo: (path: string) => void;
}) {
  const { read, pending } = shownTools(usage, tools);
  if (!read.length && !pending.length) return null;
  const address = '/usage' + hash;
  return <section className="meters" aria-label="Usage">
    {read.map(tool => <Tool key={tool.id} tool={tool} now={now} />)}
    {pending.map(({ id, name }) => <section key={id} className="section" aria-label={name}>
      <div className="section-head"><h2 className={`tool ${id}`}>{name}</h2></div><p className="note muted">Reading the limits…</p></section>)}
    <a className="past-usage" href={address} onClick={event => follow(event, address, onGo)}>Past usage</a>
  </section>;
}

const count = (value: number) => value >= 999_500 ? `${(value / 1e6).toFixed(1)}M`
  : value >= 1000 ? `${Math.round(value / 1e3)}k` : String(value);

function cell(item: IssueTokens, host: 'claude' | 'codex') {
  const tokens = item[host];
  return tokens ? `${count(tokens.input)} in · ${count(tokens.output)} out` : <span className="muted">—</span>;
}

const issueName = ({ issue }: IssueTokens) => issue === '?' ? 'No issue' : `#${issue}`;

function Tokens({ repos, counted }: { repos: RepoTokens[]; counted: boolean }) {
  const { narrow } = useContext(ViewContext);
  return <section className="section" aria-label="Tokens per issue">
    <div className="section-head"><h2>Tokens per issue, last 7 days</h2></div>
    {!repos.length && <p className="note muted">{counted ? 'No sessions in the last 7 days' : 'Counting tokens…'}</p>}
    {repos.map(repo => <div className="repo-tokens" key={repo.folder}>
      <h3>{repo.folder}</h3>
      {repo.error && <p className="note failing">{repo.error}</p>}
      {repo.issues.length > 0 && (narrow ? <ul className="rows token-list">{repo.issues.map(item => <li key={item.issue}>
        <strong>{issueName(item)}</strong>
        <span>{(['claude', 'codex'] as const).filter(host => item[host]).map(host => <span key={host}><span className={`tool ${host}`}>{hostNames[host]}</span> {cell(item, host)}</span>)}</span>
      </li>)}</ul> : <div className="table-scroll"><table className="tokens">
        <thead><tr><th>Issue</th><th className="claude">Claude Code</th><th className="codex">Codex CLI</th></tr></thead>
        <tbody>{repo.issues.map(item => <tr key={item.issue}>
          <td>{issueName(item)}</td>
          <td>{cell(item, 'claude')}</td><td>{cell(item, 'codex')}</td>
        </tr>)}</tbody>
      </table></div>)}
    </div>)}
  </section>;
}

/** The number of tools and the limit that runs out first. */
function totals({ limits }: UsageState) {
  const open = limits.flatMap(tool => tool.windows.map(item => ({ tool, item })));
  const [low] = open.sort((a, b) => a.item.remaining - b.item.remaining);
  return [`${limits.length} ${limits.length === 1 ? 'tool' : 'tools'}`,
    low && `lowest: ${low.tool.name} ${low.item.label} ${low.item.remaining}% left`].filter(Boolean).join(' · ');
}

/** What each GitHub host still answers in this window. */
function Calls({ budgets }: { budgets: Budgets }) {
  const hosts = Object.entries(budgets);
  if (!hosts.length) return null;
  return <section className="section" aria-label="GitHub calls left">
    <div className="section-head"><h2>GitHub calls left</h2></div>
    <ul className="rows">{hosts.map(([host, resources]) => <li key={host}><div><span>{host}</span>
      <span className="muted">{Object.entries(resources).map(([name, quota]) =>
        `${name}: ${quota.remaining.toLocaleString()} / ${quota.limit.toLocaleString()}`).join(' · ') || 'unknown'}</span></div></li>)}</ul>
  </section>;
}

export function Usage({ usage, status }: { usage?: UsageState; status: Status }) {
  return <>
    <Header title="Usage" totals={usage?.limits.length ? totals(usage) : undefined} status={status} />
    {usage && <>
      {usage.limits.length ? usage.limits.map(tool => <Tool tool={tool} now={status.now} key={tool.id} />)
        : <p className="empty">Reading the limits…</p>}
      <Tokens repos={usage.tokens} counted={usage.tokensAt !== undefined} />
    </>}
    <Calls budgets={status.budgets ?? {}} />
  </>;
}
