import { useContext } from 'react';
import { follow } from './follow';
import { Icon } from './icons';
import { ViewContext } from './phone';
import { isTab, screens, type Route, type ScreenId } from './routes';

/** A screen without a count here has no data yet, so its count stays hidden. */
export type Counts = Partial<Record<ScreenId, number | string>>;
const countClass: Partial<Record<ScreenId, string>> = { home: 'count badge', tools: 'count update' };

export function Sidebar({ route, counts, sample, hash, onGo, onSearch }: {
  route: Route; counts: Counts; sample?: boolean; hash: string;
  onGo: (path: string) => void; onSearch: () => void;
}) {
  const { narrow } = useContext(ViewContext);
  const current = isTab(route) ? 'home' : route === 'transcript' ? 'home' : route === 'repo' || route === 'review' ? 'repos' : route;
  // A phone has these as a bar at the bottom, and its search in the header.
  return <aside className="sidebar">
    {!narrow && <><div className="product">dev-mods{sample && <small>Sample data</small>}</div>
      <button type="button" className="search" onClick={onSearch}>Search or run… <kbd>Ctrl K</kbd></button></>}
    {/* The fragment holds the token, so it stays on every address, new tabs included. */}
    <nav aria-label="Screens">{screens.map(screen =>
      <a key={screen.id} href={screen.path + hash} aria-current={current === screen.id ? 'page' : undefined}
        onClick={event => follow(event, screen.path + hash, onGo)}>
        {narrow && <Icon name={screen.id} />}
        <span>{screen.label}</span>
        {counts[screen.id] !== undefined && (!narrow || screen.id === 'home') && <em className={countClass[screen.id] ?? 'count'}
          title={screen.id === 'home' ? 'Needs you' : undefined}>{counts[screen.id]}</em>}
        {!narrow && <kbd>{screen.key}</kbd>}
      </a>)}
    </nav>
  </aside>;
}
