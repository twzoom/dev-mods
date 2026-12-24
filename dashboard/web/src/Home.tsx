import { useState } from 'react';
import type { Planets } from '../../planets';
import type { CraftKind } from './art';
import { views } from './commands';
import { follow } from './follow';
import { Limits } from './Limits';
import { Header, type Status } from './Header';
import { tabs, type TabId } from './routes';
import { Solar } from './Solar';
import type { HomeView, InboxItem, Repo, Session, SessionHost, ToolsState, UsageState } from './state';
import { Toast } from './Toast';
import { AgentSwitch, useWork, type WorkActions } from './useWork';
import { inStage, matches, stages, tabCounts, tabRows, type WorkItem } from './work';
import { WorkRow } from './WorkRow';

export type Notifications = { on: boolean; problem: string; onToggle: () => void };

/** How many issues that nobody started the whole board lists; their own tab has them all. */
const FEW = 8;
const nothing: Record<TabId, string> = {
  home: 'No open issues, pull requests or agents yet.',
  inbox: 'Nothing needs you right now.',
  agents: 'No agent sessions yet. Sessions appear once the agent-events plugin is installed (just update) and a Claude Code or Codex session starts.',
  pulls: 'No open pull requests.',
  issues: 'No issues are waiting to be started.',
};

/** Every issue, agent and pull request on one board, or the solar system. */
export function Home({ repos, items, tab = 'home', inbox = [], sessions = [], usage, tools, planets = {}, solar, onPlanet = () => {}, view, status, hash, hosts, actions, notifications, onGo, onView, onBatch = () => {} }: {
  repos?: Repo[]; items: WorkItem[]; tab?: TabId; inbox?: InboxItem[]; sessions?: Session[]; usage?: UsageState; tools?: ToolsState; planets?: Planets;
  solar?: { agents?: CraftKind; planet?: string }; onPlanet?: (folder: string, style: string) => void; view: HomeView; status: Status; hash: string;
  hosts: SessionHost[]; actions: WorkActions; notifications: Notifications;
  onGo: (path: string) => void; onView: (view: HomeView) => void; onBatch?: () => void;
}) {
  const [text, setText] = useState('');
  const [folder, setFolder] = useState('');
  const work = useWork(repos ?? [], hosts, actions, sessions, usage);
  const working = items.filter(item => item.stage === 'working').length;
  const totals = repos && [`${repos.length} ${repos.length === 1 ? 'repo' : 'repos'}`, working > 0 && `agents work on ${working}`].filter(Boolean).join(' · ');
  const error = [status.error, notifications.problem].filter(Boolean).join(' · ');
  return <>
    <Header title="Home" totals={totals} status={{ ...status, error }}>
      <fieldset className="switch" aria-label="Home view" disabled={!repos}>
        {views.map(item => <label key={item.id}>
          <input type="radio" name="home-view" value={item.id} checked={view === item.id} onChange={() => onView(item.id)} />
          {item.label} <kbd>{item.key}</kbd>
        </label>)}
      </fieldset>
      <button type="button" aria-pressed={notifications.on} onClick={notifications.onToggle}>
        Notifications: {notifications.on ? 'on' : 'off'}</button>
      <button type="button" className="primary" disabled={!repos} onClick={onBatch}>Start batch</button>
    </Header>
    {repos && (view === 'solar' ? <Solar repos={repos} inbox={inbox} sessions={sessions} usage={usage} planets={planets} now={status.now}
      hash={hash} merger={work} initial={solar} onGo={onGo} onPlanet={onPlanet} /> : <>
      <div className="toolbar">
        <Tabs tab={tab} items={items} hash={hash} onGo={onGo} />
        <div className="filters">
          <input type="search" value={text} aria-label="Filter by title or number" placeholder="Filter…" onChange={event => setText(event.target.value)} />
          {repos.length > 1 && <select value={folder} aria-label="Repo" onChange={event => setFolder(event.target.value)}>
            <option value="">All repos</option>
            {repos.map(repo => <option key={repo.folder}>{repo.folder}</option>)}
          </select>}
        </div>
      </div>
      <div className="launching"><AgentSwitch work={work} /><Limits usage={usage} tools={tools} now={status.now} hash={hash} onGo={onGo} /></div>
      <Board repos={repos} items={items} tab={tab} text={text} folder={folder} now={status.now} hash={hash} work={work} onGo={onGo} />
    </>)}
    <Toast note={work.note} failure={work.failure} />
    {work.dialog}
  </>;
}

function Tabs({ tab, items, hash, onGo }: { tab: TabId; items: WorkItem[]; hash: string; onGo: (path: string) => void }) {
  const counts: Partial<Record<TabId, number>> = tabCounts(items);
  return <nav className="tabs" aria-label="Show">{tabs.map(({ id, label, path, key }) =>
    <a key={id} href={path + hash} aria-current={tab === id ? 'page' : undefined} title={`Press ${key}`} onClick={event => follow(event, path + hash, onGo)}>
      {label}{!!counts[id] && <em className={id === 'inbox' ? 'count badge' : 'count'}>{counts[id]}</em>}</a>)}
  </nav>;
}

export function Board({ repos, items, tab, text = '', folder = '', now, hash, work, onGo }: {
  repos: Repo[]; items: WorkItem[]; tab: TabId; text?: string; folder?: string; now: number; hash: string;
  work: ReturnType<typeof useWork>; onGo: (path: string) => void;
}) {
  if (repos.length === 0 && !items.length) {
    return <p className="empty">No repositories found. Put GitHub checkouts in the root folder named in ~/.dev-mods/settings.json.</p>;
  }
  const filtered = Boolean(text.trim() || folder);
  const inTab = items.filter(tabRows[tab]);
  const shown = inTab.filter(item => matches(item, text, folder));
  const pending = repos.filter(repo => repo.fetchedAt === undefined && (!folder || repo.folder === folder)).map(repo => repo.folder);
  const rows = (list: WorkItem[]) => <ul className="rows">{list.map(item =>
    <WorkRow key={item.key} item={item} now={now} work={work} showRepo hash={hash} onGo={onGo} />)}</ul>;
  return <>
    {pending.length > 0 && <p className="note muted">Waiting for GitHub: {pending.join(', ')}</p>}
    {shown.length === 0 && <p className="empty">{filtered && inTab.length ? 'Nothing matches the filter.' : nothing[tab]}</p>}
    {tab === 'home' && !filtered && shown.length > 0 && !shown.some(item => item.stage === 'needs') && <p className="calm">✓ {nothing.inbox}</p>}
    {stages.map(({ id, title }) => {
      const found = inStage(shown, id);
      if (!found.length) return null;
      if (id === 'done') {
        return <section key={id} className="section" aria-label={title}><details className="group">
          <summary>{`${title} · ${found.length}`}</summary>{rows(found)}</details></section>;
      }
      const few = tab === 'home' && !filtered && id === 'todo' ? found.slice(0, FEW) : found;
      return <section key={id} className="section" aria-label={title}>
        <div className="section-head"><h2>{`${title} · ${found.length}`}</h2>
          {few.length < found.length && <a href={'/issues' + hash} onClick={event => follow(event, '/issues' + hash, onGo)}>Show all {found.length}</a>}</div>
        {rows(few)}
      </section>;
    })}
  </>;
}
