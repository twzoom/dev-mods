import type { ReactNode } from 'react';
import { ago } from '../../../plugins/gh-status/hooks/gh';
import { Header, type Status } from './Header';
import type { ToolRow, ToolsState } from './state';

type Props = { tools: ToolsState; now: number; onUpdate: (tool?: string) => void };
/** A screen is a list of sections, so a later feature adds one here. */
const sections: { id: string; title: string; render: (props: Props) => ReactNode }[] = [
  { id: 'clis', title: 'Agent CLIs', render: props => <Clis {...props} /> },
];

const installs: Record<string, string> = {
  native: 'native', npm: 'npm', homebrew: 'Homebrew', winget: 'WinGet',
  standalone: 'standalone installer', unknown: 'unknown install',
};

const since = (at: number, now: number) => `${ago(new Date(at).toISOString(), now)} ago`;

function result(row: ToolRow, { tools, now }: Props): [string, string][] {
  if (row.state === 'missing') return [['Not installed', 'details muted']];
  if (row.state === 'off') return [['Turned off in settings', 'details muted']];
  if (tools.running?.current === row.id) return [['Updating…', 'running']];
  if (tools.running?.pending.includes(row.id)) return [['Waiting', 'details muted']];
  const lines: [string, string][] = [];
  if (row.last?.skipped) {
    const retry = row.retryAt ? ` Retries in ${Math.max(1, Math.ceil((row.retryAt - now) / 60_000))} min.` : '';
    lines.push([`Skipped: ${row.last.skipped}.${retry}`, 'details muted']);
  }
  if (row.failure) lines.push([`✗ Failed ${since(row.failure.at, now)}: ${row.failure.error}`, 'failing']);
  else if (row.last?.ok) {
    const { before, after, at } = row.last;
    lines.push([before === after ? `✓ Up to date, checked ${since(at, now)}`
      : `✓ Updated ${before} → ${after}, ${since(at, now)}`, 'passing']);
  } else if (!row.last) lines.push(['Not updated yet', 'details muted']);
  const { state, detail } = row.plugins;
  lines.push(state === 'match' ? ['✓ Plugins match main', 'passing']
    : state === 'differs' ? [`✗ Plugins differ: ${detail}`, 'failing'] : ['Plugins: unknown', 'details muted']);
  return lines;
}

function Clis(props: Props) {
  const { tools, onUpdate } = props;
  return <ul className="rows tools">{tools.rows.map(row => <li key={row.id}>
    <span className={`name tool ${row.id}`}>{row.name}</span>
    <span className="version">{row.version ?? 'not found'}<br />
      <span className="details muted">{row.install && installs[row.install]}</span></span>
    <span className="result">{result(row, props).map(([text, className]) =>
      <span className={className} key={text}>{text}</span>)}</span>
    <button type="button" aria-label={`Update ${row.name}`} disabled={row.state !== 'on' || Boolean(tools.running)}
      onClick={() => onUpdate(row.id)}>Update</button>
  </li>)}</ul>;
}

function totals({ rows, running, nextRun }: ToolsState, now: number) {
  const on = rows.filter(row => row.state === 'on');
  const failed = on.filter(row => row.failure).length;
  const hours = nextRun && Math.max(0, Math.round((nextRun - now) / 3600_000));
  return [`${on.length} ${on.length === 1 ? 'CLI' : 'CLIs'}`, failed && `${failed} failed`,
    running ? 'updating' : hours !== undefined && `next daily run in ${hours} h`].filter(Boolean).join(' · ');
}

export function Tools({ tools, status, note, onUpdate }: {
  tools?: ToolsState; status: Status; note?: string; onUpdate: (tool?: string) => void;
}) {
  const error = [status.error, tools?.error].filter(Boolean).join(' · ');
  const current = tools?.running?.current;
  const progress = current && `Updating ${tools.rows.find(row => row.id === current)?.name}…`;
  return <>
    <Header title="Tools" totals={tools?.rows.length ? totals(tools, status.now) : undefined}
      note={progress || note} status={{ ...status, error }}>
      <button type="button" className="primary" disabled={!tools?.rows.length || Boolean(tools.running)}
        onClick={() => onUpdate()}>Update all</button>
    </Header>
    {tools && (tools.rows.length
      ? sections.map(section => <section className="section" key={section.id} aria-label={section.title}>
        <div className="section-head"><h2>{section.title}</h2></div>
        {section.render({ tools, now: status.now, onUpdate })}
      </section>)
      : <p className="empty">Reading the installed CLIs…</p>)}
  </>;
}
