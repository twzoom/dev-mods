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
import { useNewSession } from './NewSession';
import { Palette } from './Palette';
import type { PhoneActions } from './PhoneAccess';
import { RepoDetail, type RepoActions } from './RepoDetail';
import { Review } from './Review';
import { NARROW, savedView, storeView, useNarrow, ViewContext } from './phone';
import { agentFrom, isHome, LIST, paneFrom, parseRoute, pickFrom, pullNumber, repoFolder, repoPath, rowFrom, rowPath, screens, sendFrom, solarFrom, type Route } from './routes';
import { isPhone, renew, token } from './session';
import { Sidebar } from './Sidebar';
import { Update } from './Update';
import { expected, holdsWork } from './restart';
import { Transcript, type FollowTranscript } from './Transcript';
import { Usage } from './Usage';
import type { Act } from './useWork';
import { workItems } from './work';
import { actOn, answerAgent, batchPlan, changeReview, changes, cleanupPlan, cleanupRun, clearSessions, commit, dismissItem, followTranscript, merge, mergeReady, mockupImage, mockups, openReview, pairPhone, push, removePhone, replyTo, resumeReview, reviewMockups, search, sendReview, setHomeView, setPlanet, startAgent, startSession, startBatch, resolveBatch, stopMergeReady, update, subscribe, type HomeView, type SessionHost, type State } from './state';

const noActions: RepoActions = {
  merge: (_folder, number) => Promise.reject(new Error(`Could not merge #${number}`)),
  mergeReady: () => Promise.reject(new Error('Could not start Merge ready')),
  stopMergeReady: () => Promise.reject(new Error('Could not stop Merge ready')),
  batchPlan: () => Promise.reject(new Error('Could not order the issues')),
  startBatch: () => Promise.reject(new Error('Could not start the batch')),
  resolveBatch: () => Promise.reject(new Error('Could not update the batch')),
  dismiss: () => Promise.reject(new Error('Could not dismiss the warning')),
  clear: () => Promise.reject(new Error('Could not clear the sessions')),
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
  reviews: {
    open: () => Promise.reject(new Error('Could not read the diff')),
    change: () => Promise.reject(new Error('Could not change the draft')),
    send: () => Promise.reject(new Error('Could not send the review')),
    resume: () => Promise.reject(new Error('Could not resume the agent')),
  },
};
const noPhones: PhoneActions = { pair: () => Promise.reject(new Error('Could not make a code')), remove: () => Promise.reject(new Error('Could not remove the phone')) };
const noAct: Act = () => Promise.reject(new Error('Could not reach that agent'));

const connection = () => isPhone() ? { renew, quiet: 60_000 } : {};
const followAgent: FollowTranscript = (session, count, signal, onPart, onError) =>
  void followTranscript(token, session, count, signal, onPart, onError, connection());

/** The agent CLIs that are on and can be started from here. */
const startable = (state: State) => (['claude', 'codex'] as SessionHost[]).filter(id =>
  state.tools?.rows.some(tool => tool.id === id && tool.state === 'on'));

export function Dashboard({ state, error, actionError, route, now, view, folder, pane, hash = '', actions = noActions, act = noAct, notifications = { on: false, problem: '', onToggle: () => {} }, onGo = () => {}, onSearch = () => {}, onView = () => {}, note, onUpdate = () => {}, solar, onPlanet, picking, onBatch, onSession = () => {}, pull, sending, said, onSent = () => {}, mic = false, phone = false, phones = noPhones, narrow = false, agent, row, onFollow = () => {}, onBack = () => {} }: {
  state?: State; error: string; actionError?: string; route: Route; now: number; view?: HomeView; folder?: string; pane?: 'setup'; hash?: string; actions?: RepoActions; act?: Act; notifications?: Notifications;
  onGo?: (path: string) => void; onSearch?: () => void; onView?: (view: HomeView) => void;
  note?: string; onUpdate?: (tool?: string) => void;
  solar?: ReturnType<typeof solarFrom>; onPlanet?: (folder: string, style: string) => void;
  picking?: boolean; onBatch?: () => void;
  /** Asks for a new session, in this repo or one to choose. */
  onSession?: (folder?: string) => void;
  /** The pull request whose diff is open. */
  pull?: number; sending?: boolean; onSent?: (folder: string, message: string) => void;
  /** What the screen before this one did. */
  said?: string;
  /** This browser can record. */
  mic?: boolean;
  /** This is a paired phone, not the dashboard's own machine. */
  phone?: boolean; phones?: PhoneActions;
  /** The window has the width of a phone. */
  narrow?: boolean;
  /** The agent whose transcript is open, and the row that the address leads to. */
  agent?: ReturnType<typeof agentFrom>; row?: string;
  onFollow?: FollowTranscript; onBack?: (path: string) => void;
}) {
  // A failed action never hides a connection or scan error.
  const errors = [actionError, error || state?.error].filter(Boolean).join(' · ');
  const status: Status = { updated: state?.updated, now, error: errors, budgets: state?.budgets, pauses: state?.pauses };
  const hosts = state ? startable(state) : [];
  const items = useMemo(() => state ? workItems(state) : [], [state]);
  const needs = items.filter(item => item.stage === 'needs').length;
  const title = screens.find(screen => screen.id === route)?.label ?? 'Not found';
  function content() {
    if (isHome(route)) {
      return <Home repos={state?.repos} items={items} row={row} inbox={state?.inbox} hosts={hosts} actions={{ ...actions, act }}
        notifications={notifications} view={route === 'list' ? 'list' : solar ? 'solar' : view ?? state?.homeView ?? 'list'}
        sessions={state?.sessions} usage={state?.usage} tools={state?.tools} planets={state?.planets} solar={solar} onPlanet={onPlanet} status={status} hash={hash} onGo={onGo} onView={onView} onBatch={onBatch} onSession={onSession} />;
    }
    if (route === 'repo' || route === 'review') {
      const repo = state?.repos.find(item => item.folder === folder);
      if (repo && route === 'review' && pull) return <Review key={`${repo.folder}#${pull}`} repo={repo} number={pull} status={status} actions={actions.reviews}
        sending={sending} hash={hash} onGo={onGo} onSent={message => onSent(repo.folder, message)} />;
      // Keyed, so one repo's search and messages never show on another.
      if (repo) return <RepoDetail key={repo.folder} repo={repo} status={status} actions={actions} act={act} pane={pane === 'setup'} said={said}
        sessions={state!.sessions} inbox={state!.inbox} usage={state!.usage} hosts={hosts} hash={hash} onGo={onGo}
        onSession={() => onSession(repo.folder)} picking={picking} onPick={open => onGo(repoPath(repo.folder) + (open ? '?pick=batch' : '') + hash)}
        onPane={open => onGo(repoPath(repo.folder) + (open ? '?pane=setup' : '') + hash)} />;
      return <>
        <Header title={folder ?? title} status={status} />
        {state && <p className="empty">No repository named {folder}.{' '}
          <a href={'/' + hash} onClick={event => follow(event, '/' + hash, onGo)}>Go home</a></p>}
      </>;
    }
    if (route === 'transcript') {
      const session = state?.sessions?.find(each => each.host === agent?.host && each.id === agent.id);
      const item = session && items.find(each => each.sessions.includes(session));
      // Keyed, so one agent's words never show on another's page.
      if (session && item) return <Transcript key={`${session.host}:${session.id}`} session={session} item={item} repos={state!.repos} sessions={state!.sessions!}
        actions={{ ...actions, act }} status={status} hash={hash} start={onFollow} onGo={onGo} />;
      return <>
        <Header title="Transcript" status={status} back={{ address: LIST + hash, label: 'Back to Home' }} />
        {state && <p className="empty">The dashboard no longer lists this session.{' '}
          <a href={LIST + hash} onClick={event => follow(event, LIST + hash, onGo)}>Go home</a></p>}
      </>;
    }
    if (route === 'tools') return <Update tools={state?.tools} voice={state?.voice} remote={state?.remote} phone={phone} phones={phones} status={status} note={note} onUpdate={onUpdate} />;
    if (route === 'usage') return <Usage usage={state?.usage} status={status} />;
    return <>
      <Header title={title} status={status} />
      <p className="empty">No screen at this address.{' '}
        <a href={'/' + hash} onClick={event => follow(event, '/' + hash, onGo)}>Go home</a></p>
    </>;
  }
  return <ViewContext.Provider value={{ narrow, away: phone || narrow, onSearch, onBack }}><VoiceReady.Provider value={mic && state?.voice?.ready === true}><div className="shell">
    {!(narrow && route === 'transcript') && <Sidebar route={route} counts={{ home: needs || undefined }} sample={state?.sample} hash={hash}
      onGo={onGo} onSearch={onSearch} />}
    <main>
      {content()}
      {!state && <p className="empty">{error ? 'Retrying…' : 'Loading…'}</p>}
    </main>
  </div></VoiceReady.Provider></ViewContext.Provider>;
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
  const [pull, setPull] = useState(() => pullNumber(location.pathname));
  const [sending, setSending] = useState(() => sendFrom(location.search));
  const [agent, setAgent] = useState(() => agentFrom(location.pathname));
  const [row, setRow] = useState(() => rowFrom(location.search));
  const narrow = useNarrow();
  const phone = isPhone();
  const [phoneView, setPhoneView] = useState(savedView);
  const [said, setSaid] = useState('');
  const [batching, setBatching] = useState(false);
  const [palette, setPalette] = useState(false);
  const [pending, setPending] = useState<HomeView>();
  const [now, setNow] = useState(Date.now);
  const [notify, setNotify] = useState(savedChoice);
  const [notifyProblem, setNotifyProblem] = useState('');
  const seen = useRef<ReadonlySet<string>>(undefined);
  const page = useRef<string>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    void subscribe(token, controller.signal, next => {
      setState(next);
      setError('');
    }, setError, connection());
    return () => controller.abort();
  }, []);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    addEventListener('popstate', read);
    return () => { clearInterval(timer); removeEventListener('popstate', read); };
  }, []);

  useEffect(() => guardDrops(window), []);
  const sample = state?.sample;
  useEffect(() => { if (sample) seedSample(); }, [sample]);

  useEffect(() => {
    if (!actionError) return;
    const timer = setTimeout(() => setActionError(''), 10_000);
    return () => clearTimeout(timer);
  }, [actionError]);

  /** Shows what the address names. */
  function read() {
    setRoute(parseRoute(location.pathname));
    setFolder(repoFolder(location.pathname));
    setPull(pullNumber(location.pathname));
    setSending(sendFrom(location.search));
    setPane(paneFrom(location.search));
    setPicking(pickFrom(location.search));
    setSolar(solarFrom(location.search));
    setAgent(agentFrom(location.pathname));
    setRow(rowFrom(location.search));
    setSaid('');
  }

  function go(address: string) {
    const from = location.pathname;
    history.pushState({ inside: true }, '', address);
    // A diff and a transcript are long, as is any screen on a phone, and the next one starts at its top.
    const long = (path: string) => pullNumber(path) !== undefined || agentFrom(path) !== undefined;
    if (from !== location.pathname && (long(from) || long(location.pathname) || matchMedia(NARROW).matches)) scrollTo(0, 0);
    read();
  }

  /** Where the page came from, or `address` when it opened here. */
  function back(address: string) {
    if (history.state?.inside) history.back();
    else go(address);
  }

  // The dashboard was updated and serves a newer page. Looked at again with each state, so words that are being typed are kept.
  useEffect(() => {
    page.current ??= state?.page;
    if (state?.page && state.page !== page.current && !holdsWork(document)) location.reload();
  }, [state]);

  useEffect(() => {
    if (!state) return;
    const items = state.inbox ?? [];
    const fresh = announce(seen.current, items);
    seen.current = new Set(items.map(item => item.id));
    if (!notify || Notification.permission !== 'granted') return;
    for (const item of fresh) {
      const { title, body } = notificationText(item);
      const shown = new Notification(title, { body, tag: item.id });
      const row = workItems(state).find(each => each.asks.some(ask => ask.id === item.id));
      shown.onclick = () => { window.focus(); go((row ? rowPath(row.key) : LIST) + location.hash); shown.close(); };
    }
  }, [state?.inbox]);

  function startUpdate(tool?: string) {
    setActionError('');
    setNote('');
    if (route !== 'tools') go('/tools' + location.hash);
    update(token(), tool).then(setNote, (failure: Error) => setActionError(failure.message));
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
    const saved = storeView(phone, view, chosen => setHomeView(token(), chosen));
    if (!saved) { setPhoneView(view); return; }
    setPending(view);
    setActionError('');
    saved.then(
      () => setState(current => current && { ...current, homeView: view }),
      (failure: Error) => setActionError(failure.message),
    ).finally(() => setPending(current => current === view ? undefined : current));
  }

  function showView(view: HomeView) {
    if (route !== 'home') go('/' + location.hash);
    choose(view);
  }

  const starting = useNewSession(state?.repos ?? [], state ? startable(state) : [], request => startSession(token(), request), state?.usage, now, state?.models);
  const mic = canRecord();

  const commands = buildCommands(state?.repos ?? [], {
    go: path => go(path + location.hash),
    openRepo: name => go(repoPath(name) + location.hash),
    setView: showView,
    update: startUpdate,
    batch: () => setBatching(true),
    session: () => starting.ask(),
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
      // While the palette is open, keys belong to it. The view keys act on Home only.
      if (palette || (id.startsWith('view:') && !isHome(route))) return;
      event.preventDefault();
      commands.find(command => command.id === id)?.run();
    }
    addEventListener('keydown', press);
    return () => removeEventListener('keydown', press);
  });

  return <>
    <Dashboard state={state} error={expected(state?.tools?.restart, now) ? '' : error} actionError={actionError} route={route} now={now} view={phone ? phoneView : pending} folder={folder} pane={pane}
      actions={{
        merge: (name, number, head, untested) => merge(token(), name, number, head, untested),
        mergeReady: (name, prs) => mergeReady(token(), name, prs),
        stopMergeReady: name => stopMergeReady(token(), name),
        batchPlan: (name, numbers, host) => batchPlan(token(), name, numbers, host),
        startBatch: (name, numbers, host, auto) => startBatch(token(), name, numbers, host, auto),
        resolveBatch: (name, request) => resolveBatch(token(), name, request),
        dismiss: id => dismissItem(token(), id),
        clear: ended => clearSessions(token(), ended),
        search: (name, query) => search(token(), name, query),
        start: request => startAgent(token(), request),
        changes: name => changes(token(), name),
        commit: (name, request) => commit(token(), name, request),
        push: (name, head) => push(token(), name, head),
        cleanupPlan: name => cleanupPlan(token(), name),
        cleanupRun: (name, ids) => cleanupRun(token(), name, ids),
        talk: {
          answer: (session, ask, answer) => answerAgent(token(), session, ask, answer),
          reply: (session, text, ends, share) => replyTo(token(), session, text, ends, share),
          mockups: (name, number) => mockups(token(), name, number),
          mockupImage: (name, number, comment, index) => mockupImage(token(), name, number, comment, index),
          reviewMockups: (name, number, review) => reviewMockups(token(), name, number, review),
        },
        reviews: {
          open: (name, number) => openReview(token(), name, number),
          change: (name, number, change) => changeReview(token(), name, number, change),
          send: (name, number, review) => sendReview(token(), name, number, review),
          resume: (name, number, host) => resumeReview(token(), name, number, host),
        },
      }}
      act={(session, action) => actOn(token(), session, action)}
      notifications={{ on: notify, problem: notifyProblem, onToggle: toggleNotifications }}
      hash={location.hash} onGo={go} onSearch={() => setPalette(true)} onView={showView}
      note={note} onUpdate={startUpdate} mic={mic} phone={phone} narrow={narrow} agent={agent} row={row} onFollow={followAgent} onBack={back}
      phones={{ pair: () => pairPhone(token()), remove: id => removePhone(token(), id) }} solar={solar} picking={picking} onBatch={() => setBatching(true)} onSession={starting.ask}
      pull={pull} sending={sending} said={said} onSent={(name, message) => { go(repoPath(name) + location.hash); setSaid(message); }}
      onPlanet={(name, style) => {
        setActionError('');
        setPlanet(token(), name, style).catch((failure: Error) => setActionError(failure.message));
      }} />
    {batching && state && <BatchRepos repos={state.repos} onClose={() => setBatching(false)} onPick={name => {
      setBatching(false);
      go(`${repoPath(name)}?pick=batch${location.hash}`);
    }} />}
    <VoiceReady.Provider value={mic && state?.voice?.ready === true}>{starting.view}</VoiceReady.Provider>
    {palette && <Palette commands={commands} onClose={() => setPalette(false)} />}
  </>;
}
