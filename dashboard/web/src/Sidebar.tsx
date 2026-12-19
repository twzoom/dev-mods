import { screens, type Route, type ScreenId } from './routes';

/** A screen without a count here has no data yet, so its count stays hidden. */
export type Counts = Partial<Record<ScreenId, number | string>>;
const countClass: Partial<Record<ScreenId, string>> = { inbox: 'count badge', tools: 'count update' };

export function Sidebar({ route, counts, sample, hash, onGo, onSearch }: {
  route: Route; counts: Counts; sample?: boolean; hash: string;
  onGo: (path: string) => void; onSearch: () => void;
}) {
  return <aside className="sidebar">
    <div className="product">dev-mods{sample && <small>Sample data</small>}</div>
    <nav aria-label="Screens">{screens.map(screen =>
      <a key={screen.id} href={screen.path} aria-current={route === screen.id ? 'page' : undefined}
        onClick={event => {
          event.preventDefault();
          // The fragment holds the token, so it stays on every address.
          onGo(screen.path + hash);
        }}>
        <span>{screen.label}</span>
        {counts[screen.id] !== undefined && <em className={countClass[screen.id] ?? 'count'}>{counts[screen.id]}</em>}
        <kbd>{screen.key}</kbd>
      </a>)}
    </nav>
    <button type="button" className="search" onClick={onSearch}>Search or run a command <kbd>Ctrl K</kbd></button>
  </aside>;
}
