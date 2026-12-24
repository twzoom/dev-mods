import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MAX_SECONDS } from '../../voice';
import { over } from '../../words';
import { cancelOnEscape, cursorIn, dictation, holds, insertAt, useDictation, type Dictated } from './dictation';

/** Whether this browser can record and the server can write it down. */
export const VoiceReady = createContext(false);

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(timer); }, []);
  return <span className="running">Recording {clock(Math.min(MAX_SECONDS, Math.max(0, Math.floor((now - since) / 1000))))} of {clock(MAX_SECONDS)}</span>;
}

const Microphone = () => <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
  <rect x="5.75" y="1" width="4.5" height="8.5" rx="2.25" /><path d="M3 7.5a5 5 0 0 0 10 0M8 12.5V15" /></svg>;

/** The mic button of the box `label` and how its dictation goes. `mine` is that dictation, `busy` says that another box has one or keeps its recording. */
export function DictateBar({ label, mine, busy = false, onStart, onStop, onCancel, onRetry }: {
  label: string; mine?: Dictated; busy?: boolean; onStart: () => void; onStop: () => void; onCancel: () => void; onRetry: () => void;
}) {
  const failed = mine?.phase === 'failed' ? mine : undefined;
  const running = mine && !failed;
  return <div className="actions dictate">
    {!running && !failed?.retry && <button type="button" className="small" aria-label={`Dictate: ${label}`} disabled={busy}
      title={busy ? 'Another box is being dictated or still has its recording' : 'Speak instead of typing. The recording stays on your machines.'} onClick={onStart}><Microphone /> Dictate</button>}
    {mine?.phase === 'recording' && <button type="button" className="small" aria-label={`Stop and write down: ${label}`} onClick={onStop}>Stop</button>}
    {failed?.retry && <button type="button" className="small" onClick={onRetry}>Try again</button>}
    {running && <button type="button" className="small" title="Esc" onClick={onCancel}>Cancel dictation</button>}
    {failed?.retry && <button type="button" className="small" onClick={onCancel}>Discard recording</button>}
    {mine?.phase === 'recording' && <Elapsed since={mine.since} />}
    <span role="status">{mine?.phase === 'asking' && 'Waiting for the microphone…'}{mine?.phase === 'writing' && 'Writing it down…'}</span>
    {failed && <span className="failing" role="alert">{failed.problem}</span>}
  </div>;
}

/** A text box of several lines that can also be dictated. `id` tells the boxes of the page apart. */
export function TextBox({ id, label, placeholder, rows, value, maxLength, onText }: {
  id: string; label: string; placeholder: string; rows: number; value: string; maxLength?: number; onText: (text: string) => void;
}) {
  const ready = useContext(VoiceReady);
  const state = useDictation();
  const mine = state?.key === id ? state : undefined;
  const running = mine !== undefined && mine.phase !== 'failed';
  const box = useRef<HTMLTextAreaElement>(null);
  const whole = useRef<HTMLDivElement>(null);
  const visited = useRef(false);
  const cursor = useRef<number>(undefined);

  useEffect(() => dictation.attach(id), [id]);
  useEffect(() => {
    const words = dictation.take(id);
    if (words === undefined) return;
    const next = insertAt(value, cursorIn(value, visited.current, box.current?.selectionEnd), words);
    cursor.current = next.end;
    onText(next.text);
  });
  // Only once the new text is in the box.
  useLayoutEffect(() => {
    if (cursor.current === undefined || !box.current) return;
    const at = cursor.current;
    cursor.current = undefined;
    visited.current = true;
    // The owner may be typing somewhere else by now, and setting a selection takes the focus in some browsers.
    if (document.activeElement !== document.body && !whole.current?.contains(document.activeElement)) return;
    box.current.focus();
    box.current.setSelectionRange(at, at);
  }, [value]);
  useEffect(() => {
    if (!running) return;
    // It comes before the dialog and the page, which would close something.
    const press = (event: KeyboardEvent) => cancelOnEscape(event, () => dictation.cancel());
    window.addEventListener('keydown', press, true);
    return () => window.removeEventListener('keydown', press, true);
  }, [running]);

  const extra = maxLength === undefined ? 0 : over(value, maxLength);
  return <div className="text-box" ref={whole}>
    <textarea ref={box} rows={rows} value={value} maxLength={maxLength} aria-label={label} placeholder={placeholder}
      onFocus={() => { visited.current = true; }} onChange={event => onText(event.target.value)} />
    {extra > 0 && <p className="failing" role="alert">{extra} {extra === 1 ? 'character' : 'characters'} too long to send. Shorten it first.</p>}
    {(ready || mine) && <DictateBar label={label} mine={mine} busy={holds(state)}
      onStart={() => void dictation.start(id)} onStop={() => dictation.stop()} onCancel={() => dictation.cancel()} onRetry={() => void dictation.retry()} />}
  </div>;
}
