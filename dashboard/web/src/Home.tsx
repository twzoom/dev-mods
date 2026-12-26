import { useContext, useEffect, useState } from 'react';
import type { Planets } from '../../planets';
import type { CraftKind } from './art';
import { views } from './commands';
import { follow } from './follow';
import { Limits } from './Limits';
import { Header, type Status } from './Header';
import { Icon } from './icons';
import { Menu } from './Menu';
import { ViewContext } from './phone';
import { tabs, type TabId } from './routes';
import { Solar } from './Solar';
import type { HomeView, InboxItem, Repo, Session, SessionHost, ToolsState, UsageState } from './state';
import { Toast } from './Toast';
import { AgentChoice, AgentSwitch, useWork, type WorkActions } from './useWork';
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
export function Home({ repos, items, tab = 'home', row, inbox = [], sessions = [], usage, tools, planets = {}, solar, onPlanet = () => {}, view, status, hash, hosts, actions, notifications, onGo, onView, onBatch = () => {}, onSession = () => {} }: {
  repos?: Repo[]; items: WorkItem[]; tab?: TabId; row?: string; inbox?: InboxItem[]; sessions?: Session[]; usage?: UsageState; tools?: ToolsState; planets?: Planets;
  solar?: { agents?: CraftKind; planet?: string }; onPlanet?: (folder: string, style: string) => void; view: HomeView; status: Status; hash: string;
  hosts: SessionHost[]; actions: WorkActions; notifications: Notifications;
  onGo: (path: string) => void; onView: (view: HomeView) => void; onBatch?: () => void; onSession?: () => void;
}) {
  const [text, setText] = useState('');
  const [folder, setFolder] = useState('');
  const [filtering, setFiltering] = useState(false);
  const { narrow, away } = useContext(ViewContext);
  const loaded = repos !== undefined;
  useEffect(() => {
    if (row) document.querySelector(`[data-row="${CSS.escape(row)}"]`)?.scrollIntoView({ block: 'center' });
  }, [row, loaded]);
  const work = useWork(repos ?? [], hosts, actions, sessions, usage);
  const working = items.filter(item => item.stage === 'working').length;
  const totals = repos && [`${repos.length} ${repos.length === 1 ? 'repo' : 'repos'}`, working > 0 && `agents work on ${working}`].filter(Boolean).join(' · ');
  const error = [status.error, notifications.problem].filter(Boolean).join(' · ');
  const choice = <fieldset className="switch" aria-label="Home view" disabled={!repos}>
    {views.map(item => <label key={item.id}>
      <input type="radio" name="home-view" value={item.id} checked={view === item.id} onChange={() => onView(item.id)} />
      {item.label}{!narrow && <> <kbd>{item.key}</kbd></>}
    </label>)}
  </fieldset>;
  const limits = <Limits usage={usage} tools={tools} now={status.now} hash={hash} onGo={onGo} />;
  /** A hidden filter would hide rows without a word, so closing it clears it. */
  function toggleFilter() {
    if (filtering) { setText(''); setFolder(''); }
    setFiltering(!filtering);
  }
  const phone = <>
    {view === 'list' && <button type="button" className="icon" aria-label="Filter" aria-pressed={filtering} onClick={toggleFilter}><Icon name="filter" /></button>}
    <Menu label="More for Home" title="Home">
      <button type="button" disabled={!repos} onClick={onSession}>New session</button>
      <button type="button" disabled={!repos} onClick={onBatch}>Start batch</button>
      <AgentChoice work={work} />
    </Menu>
  </>;
  return <>
    <Header title="Home" totals={totals} status={{ ...status, error }} phone={phone}>
      {choice}
      {/* A phone's browser shows none while the page is closed, so there is nothing to turn on. */}
      {!away && <button type="button" aria-pressed={notifications.on} onClick={notifications.onToggle}>
        Notifications: {notifications.on ? 'on' : 'off'}</button>}
      <button type="button" disabled={!repos} onClick={onSession}>New session</button>
      <button type="button" className="primary" disabled={!repos} onClick={onBatch}>Start batch</button>
    </Header>
    {narrow && tab === 'home' && choice}
    {repos && (view === 'solar' ? <Solar repos={repos} inbox={inbox} sessions={sessions} usage={usage} tools={tools} planets={planets} now={status.now}
      hash={hash} merger={work} initial={solar} onGo={onGo} onPlanet={onPlanet} /> : <>
      <div className="toolbar">
        <Tabs tab={tab} items={items} hash={hash} onGo={onGo} />
        {(!narrow || filtering) && <div className="filters">
          <input type="search" value={text} aria-label="Filter by title or number" placeholder="Filter…" onChange={event => setText(event.target.value)} />
          {repos.length > 1 && <select value={folder} aria-label="Repo" onChange={event => setFolder(event.target.value)}>
            <option value="">All repos</option>
            {repos.map(repo => <option key={repo.folder}>{repo.folder}</option>)}
          </select>}
        </div>}
      </div>
      {narrow ? tab === 'home' && limits : <div className="launching"><AgentSwitch work={work} />{limits}</div>}
      <Board repos={repos} items={items} tab={tab} row={row} text={text} folder={folder} now={status.now} hash={hash} work={work} onGo={onGo} />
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

export function Board({ repos, items, tab, row, text = '', folder = '', now, hash, work, onGo }: {
  repos: Repo[]; items: WorkItem[]; tab: TabId; row?: string; text?: string; folder?: string; now: number; hash: string;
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
    <WorkRow key={item.key} item={item} now={now} work={work} showRepo named={item.key === row} hash={hash} onGo={onGo} />)}</ul>;
  return <>
    {pending.length > 0 && <p className="note muted">Waiting for GitHub: {pending.join(', ')}</p>}
    {shown.length === 0 && <p className="empty">{filtered && inTab.length ? 'Nothing matches the filter.' : nothing[tab]}</p>}
    {tab === 'home' && !filtered && shown.length > 0 && !shown.some(item => item.stage === 'needs') && <p className="calm">✓ {nothing.inbox}</p>}
    {stages.map(({ id, title }) => {
      const found = inStage(shown, id);
      if (!found.length) return null;
      if (id === 'done') {
        return <section key={id} className="section" aria-label={title}><details className="group" open={found.some(item => item.key === row) || undefined}>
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
