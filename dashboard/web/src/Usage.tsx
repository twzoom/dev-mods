import { ago } from '../../../plugins/gh-status/hooks/gh';
import { Header, type Status } from './Header';
import type { IssueTokens, LimitWindow, RepoTokens, ToolLimits, UsageState } from './state';

const when = (at: number) =>
  new Date(at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const since = (at: number, now: number) => `${ago(new Date(at).toISOString(), now)} ago`;

const empty: Record<Exclude<ToolLimits['state'], 'ok' | 'error'>, string> = {
  missing: 'Not installed', off: 'Turned off in settings', none: 'No limits reported',
};

function Limit({ tool, item, now }: { tool: ToolLimits; item: LimitWindow; now: number }) {
  const reset = item.resetSinceReading;
  return <li className={reset ? 'limit stale' : 'limit'}>
    <span className="label">{item.label}</span>
    <span className="left">{reset ? `Reset since the last reading (${item.remaining}% left then)`
      : <><strong>{item.remaining}%</strong> left</>}</span>
    <div className="bar" role="meter" aria-label={`${tool.name} ${item.label}`} aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={item.remaining}><i className={tool.id} style={{ width: `${item.remaining}%` }} /></div>
    <span className="details muted">{[item.resetsAt !== undefined && `${reset ? 'reset' : 'resets'} ${when(item.resetsAt)}`,
      `read ${since(item.readAt, now)}`].filter(Boolean).join(' · ')}</span>
  </li>;
}

function Tool({ tool, now }: { tool: ToolLimits; now: number }) {
  return <section className="section" aria-label={tool.name}>
    <div className="section-head"><h2 className={`tool ${tool.id}`}>{tool.name}</h2></div>
    {tool.windows.length > 0 && <ul className="limits">{tool.windows.map(item =>
      <Limit tool={tool} item={item} now={now} key={item.id} />)}</ul>}
    {tool.state === 'error' && <p className="note failing">{tool.message}</p>}
    {tool.state !== 'ok' && tool.state !== 'error' && <p className="note muted">{empty[tool.state]}</p>}
    {tool.note && <p className="note muted">{tool.note}</p>}
  </section>;
}

const count = (value: number) => value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : `${Math.round(value / 1e3)}k`;

function cell(item: IssueTokens, host: 'claude' | 'codex') {
  const tokens = item[host];
  return tokens ? `${count(tokens.input)} in · ${count(tokens.output)} out` : <span className="muted">—</span>;
}

function Tokens({ repos, counted }: { repos: RepoTokens[]; counted: boolean }) {
  return <section className="section" aria-label="Tokens per issue">
    <div className="section-head"><h2>Tokens per issue, last 7 days</h2></div>
    {!repos.length && <p className="note muted">{counted ? 'No sessions in the last 7 days' : 'Counting tokens…'}</p>}
    {repos.map(repo => <div className="repo-tokens" key={repo.folder}>
      <h3>{repo.folder}</h3>
      {repo.error && <p className="note failing">{repo.error}</p>}
      {repo.issues.length > 0 && <div className="table-scroll"><table className="tokens">
        <thead><tr><th>Issue</th><th className="claude">Claude Code</th><th className="codex">Codex CLI</th></tr></thead>
        <tbody>{repo.issues.map(item => <tr key={item.issue}>
          <td>{item.issue === '?' ? 'No issue' : `#${item.issue}`}</td>
          <td>{cell(item, 'claude')}</td><td>{cell(item, 'codex')}</td>
        </tr>)}</tbody>
      </table></div>}
    </div>)}
  </section>;
}

/** The number of tools and the limit that runs out first. */
function totals({ limits }: UsageState) {
  const open = limits.flatMap(tool => tool.windows.filter(item => !item.resetSinceReading)
    .map(item => ({ tool, item })));
  const [low] = open.sort((a, b) => a.item.remaining - b.item.remaining);
  return [`${limits.length} ${limits.length === 1 ? 'tool' : 'tools'}`,
    low && `lowest: ${low.tool.name} ${low.item.label} ${low.item.remaining}% left`].filter(Boolean).join(' · ');
}

export function Usage({ usage, status }: { usage?: UsageState; status: Status }) {
  return <>
    <Header title="Usage" totals={usage?.limits.length ? totals(usage) : undefined} status={status} />
    {usage && <>
      {usage.limits.length ? usage.limits.map(tool => <Tool tool={tool} now={status.now} key={tool.id} />)
        : <p className="empty">Reading the limits…</p>}
      <Tokens repos={usage.tokens} counted={usage.tokensAt !== undefined} />
    </>}
  </>;
}
