import { follow } from './follow';
import { isTab, screens, type Route, type ScreenId } from './routes';

/** A screen without a count here has no data yet, so its count stays hidden. */
export type Counts = Partial<Record<ScreenId, number | string>>;
const countClass: Partial<Record<ScreenId, string>> = { home: 'count badge', tools: 'count update' };

export function Sidebar({ route, counts, sample, hash, onGo, onSearch }: {
  route: Route; counts: Counts; sample?: boolean; hash: string;
  onGo: (path: string) => void; onSearch: () => void;
}) {
  const current = isTab(route) ? 'home' : route === 'repo' || route === 'review' ? 'repos' : route;
  return <aside className="sidebar">
    <div className="product">dev-mods{sample && <small>Sample data</small>}</div>
    <button type="button" className="search" onClick={onSearch}>Search or run… <kbd>Ctrl K</kbd></button>
    {/* The fragment holds the token, so it stays on every address, new tabs included. */}
    <nav aria-label="Screens">{screens.map(screen =>
      <a key={screen.id} href={screen.path + hash} aria-current={current === screen.id ? 'page' : undefined}
        onClick={event => follow(event, screen.path + hash, onGo)}>
        <span>{screen.label}</span>
        {counts[screen.id] !== undefined && <em className={countClass[screen.id] ?? 'count'}
          title={screen.id === 'home' ? 'Needs you' : undefined}>{counts[screen.id]}</em>}
        <kbd>{screen.key}</kbd>
      </a>)}
    </nav>
  </aside>;
}
