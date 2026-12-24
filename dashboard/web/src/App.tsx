import { useEffect, useMemo, useRef, useState } from 'react';
import { BatchRepos } from './Batch';
import { buildCommands, shortcutFor } from './commands';
import { guardDrops, seedSample } from './files';
import { VoiceReady } from './Dictate';
import { canRecord } from './dictation';
import { follow } from './follow';
import { Header, type Status } from './Header';
import { Home, type Notifications } from './Home';
import { announce, blocked, choose as chooseNotifications, notificationText, savedChoice } from './notify';
import { Palette } from './Palette';
import { Repos } from './Repos';
import { RepoDetail, type RepoActions } from './RepoDetail';
import { isTab, paneFrom, parseRoute, pickFrom, repoFolder, repoPath, screens, solarFrom, type Route } from './routes';
import { Sidebar } from './Sidebar';
import { Tools } from './Tools';
import { Usage } from './Usage';
import type { Act } from './useWork';
import { tabCounts, workItems } from './work';
import { actOn, answerAgent, batchPlan, changes, cleanupPlan, cleanupRun, commit, merge, mergeReady, mockupImage, mockups, push, replyTo, reviewMockups, search, setHomeView, setPlanet, startAgent, startBatch, resolveBatch, stopMergeReady, update, subscribe, type HomeView, type SessionHost, type State } from './state';

const noActions: RepoActions = {
  merge: (_folder, number) => Promise.reject(new Error(`Could not merge #${number}`)),
  mergeReady: () => Promise.reject(new Error('Could not start Merge ready')),
  stopMergeReady: () => Promise.reject(new Error('Could not stop Merge ready')),
  batchPlan: () => Promise.reject(new Error('Could not order the issues')),
  startBatch: () => Promise.reject(new Error('Could not start the batch')),
  resolveBatch: () => Promise.reject(new Error('Could not update the batch')),
  search: () => Promise.reject(new Error('Could not search issues')),
  start: ({ number }) => Promise.reject(new Error(`Could not start #${number}`)),
  changes: () => Promise.reject(new Error('Could not read the changes')),
  commit: () => Promise.reject(new Error('Could not commit')),
  push: () => Promise.reject(new Error('Could not push')),
  cleanupPlan: () => Promise.reject(new Error('Could not look for leftovers')),
  cleanupRun: () => Promise.reject(new Error('Could not clean up')),
  talk: {
    answer: () => Promise.reject(new Error('Could not send the answer')),
    reply: () => Promise.reject(new Error('Could not send the message')),
    mockups: () => Promise.reject(new Error('Could not read the mockups')),
    mockupImage: () => Promise.reject(new Error('Could not load this image')),
    reviewMockups: () => Promise.reject(new Error('Could not send the decision')),
  },
};
const noAct: Act = () => Promise.reject(new Error('Could not reach that agent'));

/** The agent CLIs that are on and can be started from here. */
const startable = (state: State) => (['claude', 'codex'] as SessionHost[]).filter(id =>
  state.tools?.rows.some(tool => tool.id === id && tool.state === 'on'));

export function Dashboard({ state, error, actionError, route, now, view, folder, pane, hash = '', actions = noActions, act = noAct, notifications = { on: false, problem: '', onToggle: () => {} }, onGo = () => {}, onSearch = () => {}, onView = () => {}, note, onUpdate = () => {}, solar, onPlanet, picking, onBatch, mic = false }: {
  state?: State; error: string; actionError?: string; route: Route; now: number; view?: HomeView; folder?: string; pane?: 'setup'; hash?: string; actions?: RepoActions; act?: Act; notifications?: Notifications;
  onGo?: (path: string) => void; onSearch?: () => void; onView?: (view: HomeView) => void;
  note?: string; onUpdate?: (tool?: string) => void;
  solar?: ReturnType<typeof solarFrom>; onPlanet?: (folder: string, style: string) => void;
  picking?: boolean; onBatch?: () => void;
  /** This browser can record. */
  mic?: boolean;
}) {
  // A failed action never hides a connection or scan error.
  const errors = [actionError, error || state?.error].filter(Boolean).join(' · ');
  const status: Status = { updated: state?.updated, now, error: errors, budgets: state?.budgets, pauses: state?.pauses };
  const hosts = state ? startable(state) : [];
  const items = useMemo(() => state ? workItems(state) : [], [state]);
  const counts = tabCounts(items);
  const title = screens.find(screen => screen.id === route)?.label ?? 'Not found';
  function content() {
    if (isTab(route)) {
      // The other tabs are lists, whatever view Home opens with.
      return <Home repos={state?.repos} items={items} tab={route} inbox={state?.inbox} hosts={hosts} actions={{ ...actions, act }}
        notifications={notifications} view={route !== 'home' ? 'list' : solar ? 'solar' : view ?? state?.homeView ?? 'list'}
        sessions={state?.sessions} usage={state?.usage} tools={state?.tools} planets={state?.planets} solar={solar} onPlanet={onPlanet} status={status} hash={hash} onGo={onGo} onView={onView} onBatch={onBatch} />;
    }
    if (route === 'repo') {
      const repo = state?.repos.find(item => item.folder === folder);
      // Keyed, so one repo's search and messages never show on another.
      if (repo) return <RepoDetail key={repo.folder} repo={repo} status={status} actions={actions} act={act} pane={pane === 'setup'}
        sessions={state!.sessions} inbox={state!.inbox} usage={state!.usage} hosts={hosts} hash={hash} onGo={onGo}
        picking={picking} onPick={open => onGo(repoPath(repo.folder) + (open ? '?pick=batch' : '') + hash)}
        onPane={open => onGo(repoPath(repo.folder) + (open ? '?pane=setup' : '') + hash)} />;
      return <>
        <Header title={folder ?? title} status={status} />
        {state && <p className="empty">No repository named {folder}.{' '}
          <a href={'/repos' + hash} onClick={event => follow(event, '/repos' + hash, onGo)}>Show all repos</a></p>}
      </>;
    }
    if (route === 'tools') return <Tools tools={state?.tools} voice={state?.voice} status={status} note={note} onUpdate={onUpdate} />;
    if (route === 'usage') return <Usage usage={state?.usage} status={status} />;
    return <>
      <Header title={title} status={status} />
      {route === 'notFound' ? <p className="empty">No screen at this address.{' '}
        <a href={'/' + hash} onClick={event => follow(event, '/' + hash, onGo)}>Go home</a></p>
        : route === 'repos' ? state && <Repos repos={state.repos} sessions={state.sessions} now={now} hash={hash} onGo={onGo} />
          : <p className="empty">Nothing here yet. {title} arrives in a later issue.</p>}
    </>;
  }
  return <VoiceReady.Provider value={mic && state?.voice?.ready === true}><div className="shell">
    <Sidebar route={route} counts={{ home: counts.inbox || undefined, repos: state?.repos.length }} sample={state?.sample} hash={hash}
      onGo={onGo} onSearch={onSearch} />
    <main>
      {content()}
      {!state && <p className="empty">{error ? 'Retrying…' : 'Loading…'}</p>}
    </main>
  </div></VoiceReady.Provider>;
}

export function App() {
  const [state, setState] = useState<State>();
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [note, setNote] = useState('');
  const [route, setRoute] = useState(() => parseRoute(location.pathname));
  const [folder, setFolder] = useState(() => repoFolder(location.pathname));
  const [pane, setPane] = useState(() => paneFrom(location.search));
  const [solar, setSolar] = useState(() => solarFrom(location.search));
  const [picking, setPicking] = useState(() => pickFrom(location.search));
  const [batching, setBatching] = useState(false);
  const [palette, setPalette] = useState(false);
  const [pending, setPending] = useState<HomeView>();
  const [now, setNow] = useState(Date.now);
  const [notify, setNotify] = useState(savedChoice);
  const [notifyProblem, setNotifyProblem] = useState('');
  const seen = useRef<ReadonlySet<string>>(undefined);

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
    const back = () => { setRoute(parseRoute(location.pathname)); setFolder(repoFolder(location.pathname)); setPane(paneFrom(location.search)); setPicking(pickFrom(location.search)); setSolar(solarFrom(location.search)); };
    addEventListener('popstate', back);
    return () => { clearInterval(timer); removeEventListener('popstate', back); };
  }, []);

  useEffect(() => guardDrops(window), []);
  const sample = state?.sample;
  useEffect(() => { if (sample) seedSample(); }, [sample]);

  useEffect(() => {
    if (!actionError) return;
    const timer = setTimeout(() => setActionError(''), 10_000);
    return () => clearTimeout(timer);
  }, [actionError]);

  function go(address: string) {
    history.pushState(null, '', address);
    setRoute(parseRoute(location.pathname));
    setFolder(repoFolder(location.pathname));
    setPane(paneFrom(location.search));
    setPicking(pickFrom(location.search));
    setSolar(solarFrom(location.search));
  }

  useEffect(() => {
    if (!state) return;
    const items = state.inbox ?? [];
    const fresh = announce(seen.current, items);
    seen.current = new Set(items.map(item => item.id));
    if (!notify || Notification.permission !== 'granted') return;
    for (const item of fresh) {
      const { title, body } = notificationText(item);
      const shown = new Notification(title, { body, tag: item.id });
      shown.onclick = () => { window.focus(); go('/inbox' + location.hash); shown.close(); };
    }
  }, [state?.inbox]);

  function startUpdate(tool?: string) {
    setActionError('');
    setNote('');
    if (route !== 'tools') go('/tools' + location.hash);
    update(location.hash.slice(1), tool).then(setNote, (failure: Error) => setActionError(failure.message));
  }

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(''), 10_000);
    return () => clearTimeout(timer);
  }, [note]);

  function toggleNotifications() {
    setNotifyProblem('');
    chooseNotifications(!notify).then(setNotify, (failure: Error) => setNotifyProblem(failure.message || blocked));
  }

  function choose(view: HomeView) {
    if (!state) return;
    // A choice replaces the view an address asked for.
    if (solar) { history.replaceState(null, '', '/' + location.hash); setSolar(undefined); }
    setPending(view);
    setActionError('');
    setHomeView(location.hash.slice(1), view).then(
      () => setState(current => current && { ...current, homeView: view }),
      (failure: Error) => setActionError(failure.message),
    ).finally(() => setPending(current => current === view ? undefined : current));
  }

  function showView(view: HomeView) {
    if (route !== 'home') go('/' + location.hash);
    choose(view);
  }

  const commands = buildCommands(state?.repos ?? [], {
    go: path => go(path + location.hash),
    openRepo: name => go(repoPath(name) + location.hash),
    setView: showView,
    update: startUpdate,
    batch: () => setBatching(true),
  }, state?.tools?.rows);

  useEffect(() => {
    function press(event: KeyboardEvent) {
      // An open confirmation owns the keyboard.
      if (document.querySelector('dialog[open]')) return;
      const id = shortcutFor(event);
      if (!id || (event.repeat && id === 'palette')) return;
      if (id === 'palette' || id === 'close') {
        if (id === 'close' && !palette) {
          if (route === 'repo' && pane && folder) { event.preventDefault(); go(repoPath(folder) + location.hash); }
          return;
        }
        event.preventDefault();
        setPalette(id === 'palette' && !palette);
        return;
      }
      // While the palette is open, keys belong to it. The view keys act on Home and its tabs only.
      if (palette || (id.startsWith('view:') && !isTab(route))) return;
      event.preventDefault();
      commands.find(command => command.id === id)?.run();
    }
    addEventListener('keydown', press);
    return () => removeEventListener('keydown', press);
  });

  return <>
    <Dashboard state={state} error={error} actionError={actionError} route={route} now={now} view={pending} folder={folder} pane={pane}
      actions={{
        merge: (name, number, head) => merge(location.hash.slice(1), name, number, head),
        mergeReady: (name, prs) => mergeReady(location.hash.slice(1), name, prs),
        stopMergeReady: name => stopMergeReady(location.hash.slice(1), name),
        batchPlan: (name, numbers, host) => batchPlan(location.hash.slice(1), name, numbers, host),
        startBatch: (name, numbers, host) => startBatch(location.hash.slice(1), name, numbers, host),
        resolveBatch: (name, request) => resolveBatch(location.hash.slice(1), name, request),
        search: (name, query) => search(location.hash.slice(1), name, query),
        start: request => startAgent(location.hash.slice(1), request),
        changes: name => changes(location.hash.slice(1), name),
        commit: (name, request) => commit(location.hash.slice(1), name, request),
        push: (name, head) => push(location.hash.slice(1), name, head),
        cleanupPlan: name => cleanupPlan(location.hash.slice(1), name),
        cleanupRun: (name, ids) => cleanupRun(location.hash.slice(1), name, ids),
        talk: {
          answer: (session, ask, answer) => answerAgent(location.hash.slice(1), session, ask, answer),
          reply: (session, text, ends, share) => replyTo(location.hash.slice(1), session, text, ends, share),
          mockups: (name, number) => mockups(location.hash.slice(1), name, number),
          mockupImage: (name, number, comment, index) => mockupImage(location.hash.slice(1), name, number, comment, index),
          reviewMockups: (name, number, review) => reviewMockups(location.hash.slice(1), name, number, review),
        },
      }}
      act={(session, action) => actOn(location.hash.slice(1), session, action)}
      notifications={{ on: notify, problem: notifyProblem, onToggle: toggleNotifications }}
      hash={location.hash} onGo={go} onSearch={() => setPalette(true)} onView={showView}
      note={note} onUpdate={startUpdate} mic={canRecord()} solar={solar} picking={picking} onBatch={() => setBatching(true)}
      onPlanet={(name, style) => {
        setActionError('');
        setPlanet(location.hash.slice(1), name, style).catch((failure: Error) => setActionError(failure.message));
      }} />
    {batching && state && <BatchRepos repos={state.repos} onClose={() => setBatching(false)} onPick={name => {
      setBatching(false);
      go(`${repoPath(name)}?pick=batch${location.hash}`);
    }} />}
    {palette && <Palette commands={commands} onClose={() => setPalette(false)} />}
  </>;
}
