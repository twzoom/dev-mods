import { later, laterTitle, views } from './commands';
import { Header, type Status } from './Header';
import { Repos } from './Repos';
import type { HomeView, Repo } from './state';

export function Home({ repos, view, status, hash, onGo, onView }: {
  repos?: Repo[]; view: HomeView; status: Status; hash: string;
  onGo: (path: string) => void; onView: (view: HomeView) => void;
}) {
  const totals = repos && `${repos.length} ${repos.length === 1 ? 'repo' : 'repos'}`;
  return <>
    <Header title="Home" totals={totals} status={status}>
      <fieldset className="switch" aria-label="Home view" disabled={!repos}>
        {views.map(item => <label key={item.id}>
          <input type="radio" name="home-view" value={item.id} checked={view === item.id} onChange={() => onView(item.id)} />
          {item.label} <kbd>{item.key}</kbd>
        </label>)}
      </fieldset>
      {later.map((label, index) => <button type="button" key={label} disabled title={laterTitle}
        className={index === later.length - 1 ? 'primary' : undefined}>{label}</button>)}
    </Header>
    {repos && (view === 'list' ? <Repos repos={repos} now={status.now} hash={hash} onGo={onGo} />
      : <p className="empty">Solar system view arrives in a later issue.</p>)}
  </>;
}
