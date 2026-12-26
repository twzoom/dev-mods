import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { follow } from './follow';
import { Back } from './Header';
import type { Status } from './Header';
import { hostNames } from './host';
import { ViewContext } from './phone';
import { rowPath } from './routes';
import { ago, duration, sessionColor, stateName } from './sessions';
import type { Repo, Session, TranscriptPart } from './state';
import { added, MOST, talkOf, type Line, type Shown } from './talk';
import { Toast } from './Toast';
import { useWork, type WorkActions } from './useWork';
import type { WorkItem } from './work';

/** Follows a session's transcript until the signal ends it. */
export type FollowTranscript = (session: Pick<Session, 'host' | 'id'>, count: () => number, signal: AbortSignal,
  onPart: (part: TranscriptPart) => void, onError: (message: string) => void) => void;

const FIRST = 100;
const MORE = 300;
/** Within this distance the page counts as at its end. */
const NEAR = 48;
const atEnd = () => innerHeight + scrollY >= document.documentElement.scrollHeight - NEAR;
const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

function Call({ line, now, onToggle }: { line: Extract<Line, { kind: 'call' }>; now?: number; onToggle: () => void }) {
  const [open, setOpen] = useState(false);
  const { tool, about, text, result, at } = line;
  return <details className="call-line" data-key={line.key} onToggle={event => { setOpen(event.currentTarget.open); onToggle(); }}>
    <summary><b>{tool}</b><span className="about">{about}</span>
      {result ? <span className={result.failed ? 'failing' : 'passing'}><span aria-hidden="true">{result.failed ? '✗' : '✓'}</span>
        <span className="unseen">{result.failed ? 'failed' : 'done'}</span></span>
        : now !== undefined && <span className="running">● {at === undefined ? 'running' : duration(now - at)}</span>}</summary>
    {/* A long session has thousands of calls, so a closed one holds no text. */}
    {open && <pre><span className="given">{text}</span>{result?.text && `\n\n${result.text}`}</pre>}
  </details>;
}

const Row = memo(function Row({ line, name, tool, now, onToggle }: { line: Line; name: string; tool: string; now?: number; onToggle: () => void }) {
  if (line.kind === 'call') return <Call line={line} now={now} onToggle={onToggle} />;
  if (line.kind === 'note') return <p className="said-note muted" data-key={line.key}>{line.text}</p>;
  const owner = line.kind === 'owner';
  return <div className={owner ? 'said owner' : 'said'} data-key={line.key}>
    <p className="who"><b className={owner ? undefined : `tool ${tool}`}>{owner ? 'You' : name}</b>{line.at !== undefined && ` · ${clock(line.at)}`}</p>
    <p className="text">{line.text}</p>
  </div>;
});

/** The messages and calls. Without `now` nothing runs any more, so a call without a result says nothing. */
export function Talk({ lines, host, now, onToggle = () => {} }: { lines: Line[]; host: Session['host']; now?: number; onToggle?: () => void }) {
  return <>{lines.map(line => <Row key={line.key} line={line} name={hostNames[host]} tool={host} onToggle={onToggle}
    now={line.kind === 'call' && !line.result && !line.cut ? now : undefined} />)}</>;
}

/** What one agent says and does, read only and followed live. */
export function Transcript({ session, item, repos, sessions, actions, status, hash, start, onGo }: {
  session: Session; item: WorkItem; repos: Repo[]; sessions: Session[]; actions: WorkActions; status: Status; hash: string;
  start: FollowTranscript; onGo: (path: string) => void;
}) {
  const { narrow, away } = useContext(ViewContext);
  const work = useWork(repos, [], actions, sessions);
  const [shown, setShown] = useState<Shown>();
  const [lost, setLost] = useState('');
  const [round, setRound] = useState(0);
  /** The last line that was there when the reader went further up. */
  const [left, setLeft] = useState<string>();
  const end = useRef(true);
  const held = useRef(0);
  const wanted = useRef(FIRST);
  const last = useRef<string>(undefined);
  /** The first line in view and where it stood, before a part that changes what is above it. */
  const anchor = useRef<{ key: string; top: number }>(undefined);
  const list = useRef<HTMLDivElement>(null);
  const { host, id } = session;
  const lines = useMemo(() => talkOf(shown?.entries ?? []), [shown?.entries]);
  last.current = lines.at(-1)?.key;
  held.current = shown?.entries.length ?? 0;

  function look() {
    end.current = atEnd();
    setLeft(current => end.current ? undefined : current ?? last.current);
  }
  const toggled = useRef(look);

  useEffect(() => {
    addEventListener('scroll', look, { passive: true });
    return () => removeEventListener('scroll', look);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    // A new connection begins with at least what is in view, so that nothing jumps.
    start({ host, id }, () => Math.min(MOST, Math.max(wanted.current, held.current)), controller.signal, part => {
      if (part.reset && !end.current) {
        const line = [...list.current?.querySelectorAll<HTMLElement>('[data-key]') ?? []].find(each => each.getBoundingClientRect().bottom > 0);
        anchor.current = line && { key: line.dataset.key!, top: line.getBoundingClientRect().top };
      }
      setLost('');
      setShown(current => added(current, part, end.current ? MOST : Infinity));
    }, setLost);
    return () => controller.abort();
  }, [host, id, round]);

  useLayoutEffect(() => {
    const kept = anchor.current;
    anchor.current = undefined;
    if (end.current) scrollTo(0, document.documentElement.scrollHeight);
    else if (kept) {
      const line = list.current?.querySelector(`[data-key="${kept.key}"]`);
      if (line) scrollBy(0, line.getBoundingClientRect().top - kept.top);
    }
  }, [lines]);

  function toEnd() {
    end.current = true;
    setLeft(undefined);
    scrollTo(0, document.documentElement.scrollHeight);
  }

  const working = session.group === 'working';
  const place = [item.place, item.number !== undefined && `#${item.number}`].filter(Boolean).join(' ');
  const row = rowPath(item.key) + hash;
  const fresh = left === undefined ? 0 : lines.length - 1 - lines.findIndex(line => line.key === left);
  const problem = [lost || shown?.problem, status.error].filter(Boolean).join(' · ');
  const can = (action: 'terminal' | 'stop') => session.actions?.includes(action);
  const stop = <button type="button" disabled={work.busy} onClick={() => work.act(session, 'stop')}>Stop…</button>;
  const openRow = <a className="button primary" href={row} onClick={event => follow(event, row, onGo)}>Open row</a>;
  const name = <span className={`tool ${host}`}>{hostNames[host]}</span>;
  const live = working ? <span className="live running">live</span>
    : <span>{session.group === 'completed' ? 'ended' : session.state === 'finished' ? 'turn ended' : 'asked'} {ago(session.at, status.now)}</span>;
  const crumb = <a href={row} onClick={event => follow(event, row, onGo)}>{place}</a>;
  return <div className="transcript">
    <header className="transcript-head">
      {narrow && <Back address={row} label="Back" />}
      <div className="grow">
        {!narrow && <span className="crumb">{crumb}</span>}
        <h1>{item.title}</h1>
        <p>{narrow ? <>{crumb} · {name} · {live}</>
          : <>{name} · <span className={sessionColor(session)}>{stateName(session)}</span>{working && ` · ${duration(status.now - session.at)}`} · {live}</>}</p>
        {problem && <p className="error" role="alert">{problem}</p>}
      </div>
      {!narrow && <div className="actions">
        {!away && can('terminal') && <button type="button" disabled={work.busy} onClick={() => work.act(session, 'terminal')}>Open terminal</button>}
        {can('stop') && stop}
        {!working && openRow}
      </div>}
    </header>
    <div className="talk-lines" ref={list}>
      {shown?.earlier && (shown.entries.length < MOST
        ? <button type="button" className="earlier" onClick={() => { wanted.current = shown.entries.length + MORE; setRound(round + 1); }}>Show earlier</button>
        : <p className="said-note muted">Only the latest {MOST.toLocaleString()} entries are shown.</p>)}
      {shown && !lines.length && !shown.problem && <p className="empty">Nothing was said yet.</p>}
      {!shown && !lost && <p className="empty">Loading…</p>}
      <Talk lines={lines} host={host} now={working ? status.now : undefined} onToggle={toggled.current} />
    </div>
    {left !== undefined && <button type="button" className="primary to-end" onClick={toEnd}>↓ {fresh > 0 ? `${fresh} new` : 'Latest'}</button>}
    {narrow && <footer className="transcript-foot">
      <span className="grow">{stateName(session)}{working && ` · ${duration(status.now - session.at)}`}</span>
      {working && can('stop') ? stop : openRow}
    </footer>}
    <Toast note={work.note} failure={work.failure} />
    {work.dialog}
  </div>;
}
