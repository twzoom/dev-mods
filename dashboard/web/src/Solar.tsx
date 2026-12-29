import { useContext, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { ago } from '../../../plugins/gh-status/hooks/gh';
import { defaultStyle, planetStyles, SUN, type Planets } from '../../planets';
import { craft, craftKinds, crack, planet, random, type CraftKind, type PlanetId } from './art';
import { duration } from './sessions';
import { savedCraft, saveCraft } from './craft';
import { follow } from './follow';
import { Limits } from './Limits';
import { Pixels } from './Pixels';
import { ViewContext } from './phone';
import { FixButtons, type Fix } from './Start';
import { repoPath } from './routes';
import type { InboxItem, Repo, Session, SessionGroup, ToolLimits, ToolsState, UsageState } from './state';
import { LastFinished, NextLine } from './Standing';
import { conflicted, lastActivity, mainCi } from './summary';
import { colors } from './tokens';
import { age, OLD, resetText, unread } from './Usage';

const ciWords = { passing: 'PASS', running: 'RUN', failing: 'FAIL' } as const;
/** Radii in percent of the scene, and the angle of each orbit's first planet. */
const orbits = [{ x: 20, y: 19, from: 200 }, { x: 32, y: 30, from: 335 }, { x: 43, y: 40, from: 20 }];
const shownAgents = 4;
/** Drawn once, so the page's clock never repaints an agent. */
const crafts = Object.fromEntries(craftKinds.map(({ id }) => [id, { calm: craft(id, false), asking: craft(id, true) }]));

/** A repository's style: its choice, or its own default when there is none or the choice is not drawn here. */
export function styleOf(planets: Planets, folder: string): PlanetId {
  const chosen = planets[folder]?.style;
  if (chosen === SUN) return SUN;
  return planetStyles.find(item => item.id === chosen)?.id ?? defaultStyle(folder);
}

/** Places by folder order, so a planet stays put while its status changes. */
export function places(folders: string[]): Map<string, { left: number; top: number }> {
  const sorted = [...folders].sort((a, b) => a.localeCompare(b));
  return new Map(sorted.map((folder, index) => {
    const lane = index % orbits.length, orbit = orbits[lane];
    const onLane = Math.floor((sorted.length - lane - 1) / orbits.length) + 1;
    const angle = (orbit.from + 360 * Math.floor(index / orbits.length) / onLane) * Math.PI / 180;
    return [folder, { left: 50 + Math.cos(angle) * orbit.x, top: 50 + Math.sin(angle) * orbit.y }];
  }));
}

function Globe({ style, cracked, className }: { style: PlanetId; cracked?: boolean; className?: string }) {
  const picture = useMemo(() => {
    const plain = planet(style);
    return cracked ? crack(plain, colors['solar-crack'], colors['solar-page']) : plain;
  }, [style, cracked]);
  return <Pixels picture={picture} className={className} />;
}

const vars = (values: Record<string, string>) => values as CSSProperties;

/** A repository's sessions that are not over, asking ones first so they are never among those left out. */
const agentsOf = (sessions: Session[], folder: string) =>
  sessions.filter(session => session.repo === folder && session.group !== 'completed')
    .sort((a, b) => Number(b.group === 'needs-input') - Number(a.group === 'needs-input'));

export function PlanetButton({ repo, style, cracked, needsYou, agents, kind, size, selected, at, onSelect }: {
  repo: Repo; style: PlanetId; cracked: boolean; needsYou: boolean; agents: Session[]; kind: CraftKind;
  size: number; selected: boolean; at: { left: number; top: number }; onSelect: () => void;
}) {
  const ci = mainCi(repo), word = ci && ciWords[ci];
  const asking = agents.filter(session => session.group === 'needs-input').length;
  const label = [`${repo.folder} ${word ?? 'no CI runs'}`, style === SUN && 'sun', needsYou && 'needs you',
    cracked && 'conflict', agents.length > 0 && `${agents.length} ${agents.length === 1 ? 'agent' : 'agents'}`,
    asking > 0 && `${asking} asking`].filter(Boolean).join(', ');
  return <button type="button" className="planet" aria-label={label} aria-pressed={selected} onClick={onSelect}
    style={vars({ left: `${at.left}%`, top: `${at.top}%`, '--size': `${size}cqw` })}>
    <span className="disc">
      <Globe style={style} cracked={cracked} className="globe" />
      {needsYou && <span className="bang" aria-hidden="true">!</span>}
      {agents.slice(0, shownAgents).map((session, index) => {
        const waiting = session.group === 'needs-input';
        return <span key={`${session.host}-${session.id}`} className={`satellite ${kind}`} data-asking={waiting}
          style={vars({ '--angle': `${-20 + index * 360 / Math.min(agents.length, shownAgents)}deg` })}>
          <Pixels picture={crafts[kind][waiting ? 'asking' : 'calm']} />
        </span>;
      })}
      {agents.length > shownAgents && <span className="more" aria-hidden="true">+{agents.length - shownAgents}</span>}
    </span>
    <span className="planet-label" aria-hidden="true">{repo.folder}
      {word && <> <span className={`ci-${ci}`}>{word}</span></>}</span>
  </button>;
}

const stars = Array.from({ length: 220 }, (_, i) => ({
  x: Math.floor(random(i, 1, 3) * 1600), y: Math.floor(random(i, 2, 4) * 1000),
  size: random(i, 9, 1) > 0.8 ? 5 : 3.5, shade: Math.floor(random(i, 3, 2) * 3),
}));

function Sky() {
  return <svg className="sky" viewBox="0 0 1600 1000" preserveAspectRatio="none" aria-hidden="true">
    {stars.map((star, i) => <rect key={i} className={`star-${star.shade}`} x={star.x} y={star.y}
      width={star.size} height={star.size} />)}
    {orbits.map(orbit => <ellipse key={orbit.x} cx="800" cy="500" rx={orbit.x * 16} ry={orbit.y * 10} />)}
  </svg>;
}

export type Merger = { fix: Fix; merging: boolean; ask: (action: Extract<InboxItem['action'], { type: 'merge' }>) => void };

function Panel({ repo, style, cracked, agents, item, now, hash, merger, onGo, onPlanet }: {
  repo: Repo; style: PlanetId; cracked: boolean; agents: Session[]; item?: InboxItem; now: number; hash: string;
  merger: Merger; onGo: (path: string) => void; onPlanet: (folder: string, style: string) => void;
}) {
  const { narrow } = useContext(ViewContext);
  const ci = mainCi(repo), last = lastActivity(repo);
  const link = (address: string, text: string, className?: string) =>
    <a className={className} href={address + hash} onClick={event => follow(event, address + hash, onGo)}>{text}</a>;
  function mainAction(): ReactNode {
    const action = item?.action;
    if (action?.type === 'conflict' && action.issues.length)
      return <FixButtons primary action={action} fix={merger.fix} busy={merger.merging} />;
    if (action?.type === 'agents') return link('/agents', item?.kind === 'agent-resume' ? 'Resume agent' : 'Open agent', 'button primary');
    if (item?.kind === 'mockups') return link('/inbox', 'Review mockups', 'button primary');
    if (action?.type === 'tools') return link('/tools', 'Open Update', 'button primary');
    if (action?.type === 'link') {
      return <a className="button primary" href={action.url} target="_blank" rel="noreferrer">Open run</a>;
    }
    if (action?.type === 'merge') {
      return <button type="button" className="primary" disabled={merger.merging} onClick={() => merger.ask(action)}>
        Merge #{action.number}</button>;
    }
  }
  const main = mainAction();
  const open = (first: boolean) => link(repoPath(repo.folder), 'Open repo', first ? 'button primary' : 'button');
  const groups: [SessionGroup, string][] = [['needs-input', 'asking'], ['working', 'working'],
    ['review', 'inactive']];
  const busy = groups.map(([group, word]) => [agents.filter(session => session.group === group).length, word] as const)
    .filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`).join(', ');
  // On a phone the scene stays in view above it.
  if (narrow) return <aside className="planet-panel" aria-label="Planet">
    {item && <p className="status asking">{item.title}<span className="age muted">{duration(now - item.since)}</span></p>}
    <h2>{link(repoPath(repo.folder), repo.folder)}</h2>
    <p className="muted">{ci ? <span className={`ci-${ci}`}>CI {ci}</span> : 'No CI runs'}{` · Agents: ${busy || 'none'}`}{cracked && <> · <span className="failing">conflict</span></>}</p>
    <p className="standing-line"><span className="muted">Last finished</span><LastFinished repo={repo} now={now} /></p>
    <p className="standing-line"><span className="muted">Next up</span><NextLine repo={repo} sessions={agents} /></p>
    <div className="actions">{main}{open(!main)}</div>
  </aside>;
  return <aside className="planet-panel" aria-label="Planet">
    <Globe style={style} cracked={cracked} className="large" />
    <h2>{link(repoPath(repo.folder), repo.folder)}</h2>
    <p>{ci ? <><span className={`pixel ci-${ci}`}>{ciWords[ci]}</span> <span className="muted">CI on main</span></>
      : <span className="muted">No CI runs</span>}</p>
    <dl>
      <dt>Last finished</dt><dd><LastFinished repo={repo} now={now} /></dd>
      <dt>Next up</dt><dd><NextLine repo={repo} sessions={agents} /></dd>
      <dt>Open PRs</dt><dd>{repo.prs?.length ?? 0}</dd>
      <dt>Issues in work</dt><dd>{repo.issues?.filter(issue => issue.inWork).length ?? 0}</dd>
      <dt>Agents</dt><dd>{busy || 'none'}</dd>
      <dt>Conflicts</dt><dd>{cracked ? 'yes' : 'none'}</dd>
      <dt>Last activity</dt><dd>{last ? `${ago(last, now)} ago` : 'none'}</dd>
    </dl>
    <label className="picker">Planet
      <select value={style} onChange={event => onPlanet(repo.folder, event.target.value)}>
        {planetStyles.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        <option value={SUN}>Sun (center)</option>
      </select>
    </label>
    {main ?? open(true)}
  </aside>;
}

const cells = 20;

function Bars({ tool, now }: { tool: ToolLimits; now: number }) {
  return <section className={`limit-tool ${tool.id}`} aria-label={tool.name}>
    <h2>{tool.name}</h2>
    {tool.windows.map(item => {
      const full = Math.round(item.remaining / (100 / cells));
      return <div className="window" key={item.id}>
        <p><span>{item.label}</span> <span className="muted">{item.remaining}% left</span></p>
        <div className="cells" role="meter" aria-label={`${tool.name} ${item.label}`} aria-valuemin={0}
          aria-valuemax={100} aria-valuenow={item.remaining}>
          {Array.from({ length: cells }, (_, i) => <i key={i} className={i < full ? 'full' : undefined} />)}
        </div>
        {resetText(item, now) && <p className="muted">{resetText(item, now)}</p>}
        {(tool.state === 'error' || now - item.readAt > OLD) && <p className="muted">read {age(now - item.readAt)} ago</p>}
      </div>;
    })}
    {tool.windows.length > 0 && tool.unknown?.map(label => <p key={label}><span>{label}</span> <span className="muted">unknown</span></p>)}
    {tool.state !== 'ok' && <p className="muted">{tool.state === 'error' ? tool.message : unread[tool.state]}</p>}
  </section>;
}

export function Solar({ repos, inbox, sessions, usage, tools, planets, now, hash, merger, initial, onGo, onPlanet }: {
  repos: Repo[]; inbox: InboxItem[]; sessions: Session[]; usage?: UsageState; tools?: ToolsState; planets: Planets; now: number;
  hash: string; merger: Merger; initial?: { agents?: CraftKind; planet?: string };
  onGo: (path: string) => void; onPlanet: (folder: string, style: string) => void;
}) {
  const [kind, setKind] = useState<CraftKind>(() => initial?.agents ?? savedCraft());
  const { narrow } = useContext(ViewContext);
  const [picked, setPicked] = useState(initial?.planet);
  const sun = repos.find(repo => planets[repo.folder]?.style === SUN);
  const where = places(repos.filter(repo => repo !== sun).map(repo => repo.folder));
  const size = 7.5 * Math.min(1, Math.sqrt(9 / Math.max(1, where.size)));
  const selected = repos.find(repo => repo.folder === picked);
  // A cache warning is only the panel's item when nothing else asks: it must not hide a Merge or a Resume.
  const item = (folder: string) => inbox.find(entry => entry.repo === folder && entry.kind !== 'agent-cache')
    ?? inbox.find(entry => entry.repo === folder);
  const style = (repo: Repo) => repo === sun ? SUN : styleOf(planets, repo.folder);
  return <div className="solar">
    {!narrow && <div className="agent-style"><span className="muted" aria-hidden="true">Agents as</span><fieldset className="switch" aria-label="Show agents as">
      {craftKinds.map(option => <label key={option.id}>
        <input type="radio" name="agent-style" value={option.id} checked={kind === option.id}
          onChange={() => { setKind(option.id); saveCraft(option.id); }} />
        {option.label}
      </label>)}
    </fieldset></div>}
    <div className="stage">
      <div className="scene-box">
        <div className="scene">
          <Sky />
          {!sun && <span className="planet empty-sun" style={vars({ left: '50%', top: '50%', '--size': '13cqw' })}>
            <span className="disc"><Globe style={SUN} className="globe" /></span></span>}
          {repos.map(repo => <PlanetButton key={repo.folder} repo={repo} style={style(repo)} cracked={conflicted(repo)}
            needsYou={item(repo.folder) !== undefined} agents={agentsOf(sessions, repo.folder)} kind={kind}
            size={repo === sun ? 13 : size} selected={repo === selected}
            at={where.get(repo.folder) ?? { left: 50, top: 50 }}
            onSelect={() => setPicked(current => current === repo.folder ? undefined : repo.folder)} />)}
        </div>
      </div>
      {selected && <Panel repo={selected} style={style(selected)} cracked={conflicted(selected)}
        agents={agentsOf(sessions, selected.folder)} item={item(selected.folder)} now={now} hash={hash} merger={merger}
        onGo={onGo} onPlanet={onPlanet} />}
    </div>
    {narrow ? <Limits usage={usage} tools={tools} now={now} hash={hash} onGo={onGo} />
      : usage && <div className="usage-bars">{usage.limits.map(tool => <Bars key={tool.id} tool={tool} now={now} />)}</div>}
  </div>;
}
