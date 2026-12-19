import { useEffect, useState } from 'react';
import { buildCommands, shortcutFor } from './commands';
import { follow } from './follow';
import { Header, type Status } from './Header';
import { Home } from './Home';
import { Palette } from './Palette';
import { Repos } from './Repos';
import { parseRoute, screens, type Route } from './routes';
import { Sidebar } from './Sidebar';
import { setHomeView, subscribe, type HomeView, type State } from './state';

export function Dashboard({ state, error, actionError, route, now, view, selected, hash = '', onGo = () => {}, onSearch = () => {}, onView = () => {} }: {
  state?: State; error: string; actionError?: string; route: Route; now: number; view?: HomeView; selected?: string; hash?: string;
  onGo?: (path: string) => void; onSearch?: () => void; onView?: (view: HomeView) => void;
}) {
  // A failed action never hides a connection or scan error.
  const errors = [actionError, error || state?.error].filter(Boolean).join(' · ');
  const status: Status = { updated: state?.updated, now, error: errors, budgets: state?.budgets };
  const title = screens.find(screen => screen.id === route)?.label ?? 'Not found';
  function content() {
    if (route === 'home') {
      return <Home repos={state?.repos} view={view ?? state?.homeView ?? 'list'} status={status} onView={onView} />;
    }
    return <>
      <Header title={title} status={status} />
      {route === 'notFound' ? <p className="empty">No screen at this address.{' '}
        <a href={'/' + hash} onClick={event => follow(event, '/' + hash, onGo)}>Go home</a></p>
        : route === 'repos' ? state && <Repos repos={state.repos} selected={selected} />
          : <p className="empty">Nothing here yet. {title} arrives in a later issue.</p>}
    </>;
  }
  return <div className="shell">
    <Sidebar route={route} counts={{ repos: state?.repos.length }} sample={state?.sample} hash={hash}
      onGo={onGo} onSearch={onSearch} />
    <main>
      {content()}
      {!state && <p className="empty">{error ? 'Retrying…' : 'Loading…'}</p>}
    </main>
  </div>;
}

export function App() {
  const [state, setState] = useState<State>();
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [route, setRoute] = useState(() => parseRoute(location.pathname));
  const [selected, setSelected] = useState<string>();
  const [palette, setPalette] = useState(false);
  const [pending, setPending] = useState<HomeView>();
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const controller = new AbortController();
    void subscribe(location.hash.slice(1), controller.signal, next => {
      setState(next);
      setError('');
    }, setError);
    return () => controller.abort();
  }, []);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    const back = () => { setRoute(parseRoute(location.pathname)); setSelected(undefined); };
    addEventListener('popstate', back);
    return () => { clearInterval(timer); removeEventListener('popstate', back); };
  }, []);

  useEffect(() => {
    if (!actionError) return;
    const timer = setTimeout(() => setActionError(''), 10_000);
    return () => clearTimeout(timer);
  }, [actionError]);

  function go(address: string) {
    history.pushState(null, '', address);
    setRoute(parseRoute(location.pathname));
    setSelected(undefined);
  }

  function choose(view: HomeView) {
    if (!state) return;
    setPending(view);
    setActionError('');
    setHomeView(location.hash.slice(1), view).then(
      () => setState(current => current && { ...current, homeView: view }),
      (failure: Error) => setActionError(failure.message),
    ).finally(() => setPending(current => current === view ? undefined : current));
  }

  const commands = buildCommands(state?.repos ?? [], {
    go: path => go(path + location.hash),
    openRepo: folder => { go('/repos' + location.hash); setSelected(folder); },
    setView: view => { if (route !== 'home') go('/' + location.hash); choose(view); },
  });

  useEffect(() => {
    function press(event: KeyboardEvent) {
      const id = shortcutFor(event);
      if (!id || (event.repeat && id === 'palette')) return;
      if (id === 'palette' || id === 'close') {
        if (id === 'close' && !palette) return;
        event.preventDefault();
        setPalette(id === 'palette' && !palette);
        return;
      }
      // While the palette is open, keys belong to it. The view keys act on Home only.
      if (palette || (id.startsWith('view:') && route !== 'home')) return;
      event.preventDefault();
      commands.find(command => command.id === id)?.run();
    }
    addEventListener('keydown', press);
    return () => removeEventListener('keydown', press);
  });

  return <>
    <Dashboard state={state} error={error} actionError={actionError} route={route} now={now} view={pending} selected={selected}
      hash={location.hash} onGo={go} onSearch={() => setPalette(true)} onView={choose} />
    {palette && <Palette commands={commands} onClose={() => setPalette(false)} />}
  </>;
}
