import { useContext, useEffect, useMemo, useState } from 'react';
import type { Planets } from '../../planets';
import type { CraftKind } from './art';
import type { ReadyActions } from './Branches';
import { views } from './commands';
import { Header, type Status } from './Header';
import { Icon } from './icons';
import { Menu } from './Menu';
import { ViewContext } from './phone';
import { isQuiet, RepoCard } from './RepoCard';
import { Solar } from './Solar';
import type { HomeView, InboxItem, Repo, Session, SessionHost, ToolsState, UsageState } from './state';
import { Toast } from './Toast';
import { Meters } from './Usage';
import { AgentChoice, AgentSwitch, useWork, type Work, type WorkActions } from './useWork';
import { inStage, matches, underWay, type WorkItem } from './work';
import { ClearEnded, statusOf, WorkRow } from './WorkRow';

export type Notifications = { on: boolean; problem: string; onToggle: () => void };

/** Every repo with its work and its next issue on one screen, or the solar system. */
export function Home({ repos, items, row, inbox = [], sessions = [], usage, tools, planets = {}, solar, onPlanet = () => {}, view, status, hash, hosts, actions, notifications, onGo, onView, onBatch = () => {}, onSession = () => {} }: {
  repos?: Repo[]; items: WorkItem[]; row?: string; inbox?: InboxItem[]; sessions?: Session[]; usage?: UsageState; tools?: ToolsState; planets?: Planets;
  solar?: { agents?: CraftKind; planet?: string }; onPlanet?: (folder: string, style: string) => void; view: HomeView; status: Status; hash: string;
  hosts: SessionHost[]; actions: WorkActions & ReadyActions; notifications: Notifications;
  onGo: (path: string) => void; onView: (view: HomeView) => void; onBatch?: () => void; onSession?: (folder?: string) => void;
}) {
  const [text, setText] = useState('');
  const [filtering, setFiltering] = useState(false);
  const { narrow, away } = useContext(ViewContext);
  const work = useWork(repos ?? [], hosts, actions, sessions, usage, status.now);
  const working = items.filter(item => item.stage === 'working').length;
  const totals = repos && [`${repos.length} ${repos.length === 1 ? 'repo' : 'repos'}`, working > 0 && `agents work on ${working}`].filter(Boolean).join(' · ');
  const error = [status.error, notifications.problem].filter(Boolean).join(' · ');
  const list = view === 'list';
  const choice = <fieldset className="switch" aria-label="Home view" disabled={!repos}>
    {views.map(item => <label key={item.id}>
      <input type="radio" name="home-view" value={item.id} checked={view === item.id} onChange={() => onView(item.id)} />
      {item.label}{!narrow && <> <kbd>{item.key}</kbd></>}
    </label>)}
  </fieldset>;
  /** A hidden filter would hide rows without a word, so closing it clears it. */
  function toggleFilter() {
    if (filtering) setText('');
    setFiltering(!filtering);
  }
  const phone = <>
    {list && <button type="button" className="icon" aria-label="Filter" aria-pressed={filtering} onClick={toggleFilter}><Icon name="filter" /></button>}
    <Menu label="More for Home" title="Home">
      <button type="button" disabled={!repos} onClick={() => onSession()}>New session</button>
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
      {/* In the list each repo has its own. */}
      {!list && <>
        <button type="button" disabled={!repos} onClick={() => onSession()}>New session</button>
        <button type="button" className="primary" disabled={!repos} onClick={onBatch}>Start batch</button>
      </>}
    </Header>
    {narrow && choice}
    {repos && (list ? <>
      <Meters usage={usage} tools={tools} now={status.now} hash={hash} onGo={onGo} />
      {(!narrow || filtering) && <div className="toolbar">
        {!narrow && <AgentSwitch work={work} />}
        <input type="search" value={text} aria-label="Filter by repo, title or number" placeholder="Filter by repo, title or number…"
          onChange={event => setText(event.target.value)} />
      </div>}
      <Board repos={repos} items={items} sessions={sessions} row={row} text={text} now={status.now} hash={hash} work={work} actions={actions} onClear={() => setText('')} onGo={onGo} onSession={onSession} />
    </> : <Solar repos={repos} inbox={inbox} sessions={sessions} usage={usage} tools={tools} planets={planets} now={status.now}
      hash={hash} merger={work} initial={solar} onGo={onGo} onPlanet={onPlanet} />)}
    <Toast note={work.note} failure={work.failure} />
    {work.dialog}
  </>;
}

/** The rows that need the owner, one click away wherever their repo stands. */
function NeedsYou({ items, onShow }: { items: WorkItem[]; onShow: (key: string) => void }) {
  if (!items.length) return <p className="calm">✓ Nothing needs you right now.</p>;
  return <nav className="needs-you" aria-label="Needs you"><h2>Needs you · {items.length}</h2>
    {items.map(item => {
      const [status, color] = statusOf(item);
      return <button key={item.key} type="button" className="small" title={item.title} onClick={() => onShow(item.key)}>
        {item.place}{item.number !== undefined && ` #${item.number}`} <span className={color}>{status}</span></button>;
    })}
  </nav>;
}

function Board({ repos, items, sessions, row, text, now, hash, work, actions, onClear, onGo, onSession }: {
  repos: Repo[]; items: WorkItem[]; sessions: Session[]; row?: string; text: string; now: number; hash: string;
  work: Work; actions: ReadyActions; onClear: () => void; onGo: (path: string) => void; onSession: (folder: string) => void;
}) {
  // A new object on every click, so the same row is shown again.
  const [picked, setPicked] = useState<{ key: string }>();
  useEffect(() => { if (row) setPicked({ key: row }); }, [row]);
  const named = picked?.key ?? row;
  useEffect(() => {
    if (picked) document.querySelector(`[data-row="${CSS.escape(picked.key)}"]`)?.scrollIntoView({ block: 'center' });
  }, [picked]);
  const { cards, elsewhere } = useMemo(() => {
    const known = new Set(repos.map(repo => repo.folder));
    // In the order of their names, so that a card stays where it is while its work moves on.
    const cards = repos.map(repo => ({ repo, items: items.filter(item => item.repo?.folder === repo.folder) }))
      .sort((a, b) => Number(isQuiet(a.repo, a.items)) - Number(isQuiet(b.repo, b.items)) || a.repo.folder.localeCompare(b.repo.folder));
    return { cards, elsewhere: items.filter(item => !item.repo || !known.has(item.repo.folder)) };
  }, [repos, items]);
  const query = text.trim().toLowerCase();
  const others = elsewhere.filter(item => matches(item, text));
  const found = !query || others.length > 0 || repos.some(repo => repo.folder.toLowerCase().includes(query)) || items.some(item => matches(item, text));
  const rest = [...underWay(others), ...inStage(others, 'done')];
  return <>
    <NeedsYou items={inStage(items, 'needs')} onShow={key => {
      // The filter could hide the row.
      onClear();
      setPicked({ key });
    }} />
    {!repos.length && <p className="empty">No repositories found. Put GitHub checkouts in the root folder named in ~/.dev-mods/settings.json.</p>}
    {!found && <p className="empty">Nothing matches the filter.</p>}
    {cards.map(({ repo, items }) => <RepoCard key={repo.folder} repo={repo} items={items} sessions={sessions} work={work} actions={actions} now={now}
      row={named} text={text} hash={hash} onGo={onGo} onSession={onSession} />)}
    {rest.length > 0 && <section className="repo-block" aria-label="Elsewhere">
      <div className="repo-head"><h2>Elsewhere</h2><div className="facts muted">Tools and agents outside these repos</div>
        <div className="section-actions"><ClearEnded items={rest} work={work} /></div></div>
      <ul className="rows">{rest.map(item => <WorkRow key={item.key} item={item} now={now} work={work} onHome named={item.key === named} hash={hash} onGo={onGo} />)}</ul>
    </section>}
    {!sessions.length && <p className="note muted">No agent sessions to show. Sessions appear once the agent-events plugin is installed (just update) and a Claude Code or Codex session starts.</p>}
  </>;
}
