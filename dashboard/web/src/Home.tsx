import type { Planets } from '../../planets';
import type { CraftKind } from './art';
import { later, laterTitle, views } from './commands';
import { Header, type Status } from './Header';
import { InboxList, useInboxMerge, type Merge, type Starts } from './Inbox';
import { Repos } from './Repos';
import { Solar } from './Solar';
import type { HomeView, InboxItem, Repo, Session, UsageState } from './state';

export function Home({ repos, inbox = [], sessions = [], usage, planets = {}, solar, onPlanet = () => {}, view, status, hash, merge, starts, onGo, onView, onUpdate, updating }: {
  repos?: Repo[]; inbox?: InboxItem[]; sessions?: Session[]; usage?: UsageState; planets?: Planets;
  solar?: { agents?: CraftKind; planet?: string }; onPlanet?: (folder: string, style: string) => void; view: HomeView; status: Status; hash: string; merge: Merge; starts: Starts;
  onGo: (path: string) => void; onView: (view: HomeView) => void; onUpdate: () => void; updating?: boolean;
}) {
  const totals = repos && `${repos.length} ${repos.length === 1 ? 'repo' : 'repos'}`;
  const merger = useInboxMerge(repos ?? [], merge, starts);
  const error = [status.error, merger.failure].filter(Boolean).join(' · ');
  return <>
    <Header title="Home" totals={totals} note={merger.note} status={{ ...status, error }}>
      <fieldset className="switch" aria-label="Home view" disabled={!repos}>
        {views.map(item => <label key={item.id}>
          <input type="radio" name="home-view" value={item.id} checked={view === item.id} onChange={() => onView(item.id)} />
          {item.label} <kbd>{item.key}</kbd>
        </label>)}
      </fieldset>
      <button type="button" disabled={updating} onClick={onUpdate}>Update tools</button>
      {later.map((label, index) => <button type="button" key={label} disabled title={laterTitle}
        className={index === later.length - 1 ? 'primary' : undefined}>{label}</button>)}
    </Header>
    {repos && (view === 'list' ? <>
      {inbox.length > 0 && <section className="section" aria-label="Needs you">
        <div className="section-head"><h2>{`Needs you · ${inbox.length}`}</h2></div>
        <InboxList items={inbox} now={status.now} hash={hash} onGo={onGo} merging={merger.merging} onMerge={merger.ask} fix={merger.fix} />
      </section>}
      <Repos repos={repos} now={status.now} hash={hash} onGo={onGo} />
    </> : <Solar repos={repos} inbox={inbox} sessions={sessions} usage={usage} planets={planets} now={status.now}
      hash={hash} merger={merger} initial={solar} onGo={onGo} onPlanet={onPlanet} />)}
    {merger.dialog}
  </>;
}
