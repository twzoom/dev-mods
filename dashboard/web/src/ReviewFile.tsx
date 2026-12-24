import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { parsePatch, placeOf, type Hunk, type PatchLine } from '../../diff';
import { useDraft } from './Answer';
import { TextBox } from './Dictate';
import { useDictating } from './dictation';
import { pieces, type Piece } from './highlight';
import type { ReviewFile, ReviewNote, ReviewSide } from './state';
import { over, WORDS } from '../../words';

/** An open comment box: on a line as it was when the box opened, or for the draft comment `id`. */
export type Box = { path: string; side: ReviewSide; line: number; text: string; id?: string };
export const boxKey = ({ path, side, line, id }: Box) => id ?? `${side}:${line}:${path}`;
/** Where what is typed in a box is kept until it is added. `draft` names the pull request. */
export const typedKey = (draft: string, box: Box) => `${draft}:${boxKey(box)}`;
export type ReviewActs = {
  /** Each says whether it worked, so that a box keeps what was typed. */
  add: (box: Box, body: string) => Promise<boolean>; edit: (note: ReviewNote, body: string) => Promise<boolean>; remove: (note: ReviewNote) => Promise<boolean>;
  viewed: (path: string, on: boolean) => Promise<boolean>;
  open: (box: Box) => void; close: (box: Box) => void;
};

/** The lines of a file that show without asking. */
const MANY = 1000;
export const count = (number: number, word: string) => `${number.toLocaleString('en')} ${word}${number === 1 ? '' : 's'}`;
export const lineName = ({ side, line }: { side: ReviewSide; line: number }) => `${side === 'LEFT' ? 'deleted line' : 'line'} ${line}`;

export const Stat = ({ additions, deletions }: { additions: number; deletions: number }) =>
  <span className="stat"><b>+{additions.toLocaleString('en')}</b> <i>−{deletions.toLocaleString('en')}</i></span>;

export function CommentBox({ box, draft, body = '', acts, onSubmit }: {
  box: Box; draft: string; body?: string; acts: ReviewActs;
  /** Without it the box only gives back what was typed. */
  onSubmit?: (body: string) => Promise<boolean>;
}) {
  const [text, setText, clear] = useDraft(typedKey(draft, box), body);
  const [busy, setBusy] = useState(false);
  const label = box.id ? `Edit the comment on ${lineName(box)}` : `Comment on ${lineName(box)}`;
  const spoken = typedKey(draft, box);
  const dictating = useDictating(spoken);
  const empty = !text.trim() || over(text) > 0 || dictating;
  const whole = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const field = whole.current?.querySelector('textarea');
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
  }, []);
  async function submit() {
    if (busy || empty || !onSubmit) return;
    setBusy(true);
    const done = await onSubmit(text.trim());
    setBusy(false);
    if (done) { clear(); acts.close(box); }
  }
  return <div className="draft" ref={whole} onKeyDown={(event: KeyboardEvent) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && (event.target as Element).tagName === 'TEXTAREA') { event.preventDefault(); void submit(); }
  }}>
    <div className="top"><span>{label}</span></div>
    <TextBox id={spoken} rows={3} value={text} maxLength={WORDS} label={label} placeholder="" onText={setText} />
    <div className="actions"><span className="muted">{onSubmit && `Ctrl Enter ${box.id ? 'saves' : 'adds'} it`}</span>
      <button type="button" className="small" disabled={busy} onClick={() => { clear(); acts.close(box); }}>{onSubmit ? 'Cancel' : 'Close'}</button>
      {onSubmit && <button type="button" className="primary small" disabled={busy || empty} onClick={() => void submit()}>{box.id ? 'Save' : 'Add comment'}</button>}</div>
  </div>;
}

/** A comment of the draft, or the box that changes it. */
export function Note({ note, box, draft, locked, acts }: { note: ReviewNote; box?: Box; draft: string; locked: boolean; acts: ReviewActs }) {
  const [busy, setBusy] = useState(false);
  if (box) return <CommentBox box={box} draft={draft} body={note.body} acts={acts} onSubmit={body => acts.edit(note, body)} />;
  return <div className={note.lost ? 'draft moved' : 'draft'}>
    <div className="top"><span className={note.lost && 'asking'}>{note.lost === 'file' ? `${note.path} is no longer in this PR`
      : note.lost ? 'The line of this comment changed' : `Draft · ${lineName(note)}`}</span>
      {!locked && <><button type="button" className="small" disabled={busy} onClick={() => acts.open({ path: note.path, side: note.side, line: note.line, text: note.text, id: note.id })}>Edit</button>
        <button type="button" className="small" disabled={busy} onClick={() => { setBusy(true); void acts.remove(note).then(() => setBusy(false)); }}>Remove</button></>}</div>
    {note.lost && <pre>{note.text}</pre>}
    <p>{note.body}</p>
    {note.lost && <p className="note muted">It goes into the review's summary with its file and line, unless you remove it or comment on a line again.</p>}
  </div>;
}

const kinds = { '+': 'ln add', '-': 'ln del', ' ': 'ln', '\\': 'ln' };
const Line = memo(function Line({ line, parts, locked }: { line: PatchLine; parts: Piece[]; locked: boolean }) {
  const place = locked ? undefined : placeOf(line);
  return <div className={place ? `${kinds[line.sign]} takes` : kinds[line.sign]} data-at={place && `${place.side}:${place.line}`}>
    <span className="no">{line.old}</span><span className="no">{line.new}</span>
    <span className="sg"><span>{line.sign === '-' ? '−' : line.sign === '+' ? '+' : ''}</span>
      {place && <button type="button" className="plus" title="Add a comment" aria-label={`Comment on ${lineName(place)}`}>+</button>}</span>
    <code className={line.sign === '\\' ? 'muted' : undefined}>{parts.map((part, index) => part.color ? <span key={index} className={part.color}>{part.text}</span> : part.text)}</code>
  </div>;
});

function Lines({ path, hunks, notes, boxes, draft, locked, acts }: {
  path: string; hunks: Hunk[]; notes: ReviewNote[]; boxes: Box[]; draft: string; locked: boolean; acts: ReviewActs;
}) {
  const colored = useMemo(() => pieces(path, hunks), [path, hunks]);
  /** The line of a click. One that ends a selection is not meant for its line. */
  function press(event: MouseEvent<HTMLDivElement>) {
    const target = event.target as Element;
    const at = target.closest<HTMLElement>('[data-at]')?.dataset.at;
    if (!at || (!target.closest('button') && String(getSelection() ?? ''))) return;
    const [side, line] = [at.split(':')[0] as ReviewSide, Number(at.split(':')[1])];
    const found = hunks.flatMap(hunk => hunk.lines).find(item => { const place = placeOf(item); return place?.side === side && place.line === line; });
    if (found) acts.open({ path, side, line, text: found.text });
  }
  return <div className="lines" onClick={press}>{hunks.map((hunk, index) => {
    const rows: ReactNode[] = hunk.lines.flatMap((line, row) => {
      const place = placeOf(line);
      const here = (item: { side: ReviewSide; line: number }) => place && item.side === place.side && item.line === place.line;
      return [<Line key={row} line={line} parts={colored[index][row]} locked={locked} />,
        ...notes.filter(note => !note.lost && here(note)).map(note =>
          <Note key={note.id} note={note} box={boxes.find(box => box.id === note.id)} draft={draft} locked={locked} acts={acts} />),
        ...boxes.filter(box => !box.id && here(box) && box.text === line.text).map(box =>
          <CommentBox key={boxKey(box)} box={box} draft={draft} acts={acts} onSubmit={body => acts.add(box, body)} />)];
    });
    return <div key={index}><div className="hunk">{hunk.head}</div>{rows}</div>;
  })}</div>;
}

/** Why GitHub gives no lines, or not all of them. */
export function gap(file: ReviewFile, hunks: Hunk[]): string | undefined {
  if (file.patch === undefined) {
    return file.additions + file.deletions ? 'GitHub shows no diff for a file this large.' : 'No lines to show: binary, empty, or only moved.';
  }
  const lines = hunks.flatMap(hunk => hunk.lines);
  return lines.filter(line => line.sign === '+').length === file.additions && lines.filter(line => line.sign === '-').length === file.deletions
    ? undefined : 'Part of this diff is missing.';
}

type FileProps = { file: ReviewFile; url: string; notes: ReviewNote[]; boxes: Box[]; viewed: boolean; draft: string; locked: boolean; acts: ReviewActs };
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** One changed file. Its lines are made once it comes near the window, so that a large pull request opens at once. */
export const FileDiff = memo(function FileDiff({ file, url, notes, boxes, viewed, draft, locked, acts }: FileProps) {
  const [folded, setFolded] = useState<{ viewed: boolean; open: boolean }>();
  const [asked, setAsked] = useState(false);
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  const section = useRef<HTMLElement>(null);
  const hunks = useMemo(() => parsePatch(file.patch ?? ''), [file.patch]);
  // A choice counts until the Viewed mark changes.
  const open = folded?.viewed === viewed ? folded.open : !viewed;
  const lines = hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
  const shown = asked || lines <= MANY || notes.some(note => !note.lost);
  const missing = gap(file, hunks);
  useEffect(() => {
    if (near || !section.current) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) setNear(true); }, { rootMargin: '1200px 0px' });
    observer.observe(section.current);
    return () => observer.disconnect();
  }, [near]);
  const lost = notes.filter(note => note.lost);
  return <section ref={section} className={open ? 'file open' : 'file'} data-path={file.path} aria-label={file.path}>
    <div className="file-head">
      <button type="button" className="chev" aria-expanded={open} aria-label={`Show ${file.path}`} onClick={() => setFolded({ viewed, open: !open })}>{open ? '▾' : '▸'}</button>
      <span className="path">{file.from !== undefined && file.from !== file.path && `${file.from} → `}{file.path}</span>
      {file.status === 'removed' && <span className="tag">deleted</span>}
      {notes.length > 0 && <span className="tag">{count(notes.length, 'comment')}</span>}
      <Stat additions={file.additions} deletions={file.deletions} />
      <label><input type="checkbox" checked={viewed} onChange={event => void acts.viewed(file.path, event.target.checked)} />Viewed</label>
    </div>
    {open && <>
      {lost.map(note => <Note key={note.id} note={note} box={boxes.find(box => box.id === note.id)} draft={draft} locked={locked} acts={acts} />)}
      {missing && <p className="gap">{missing}{file.additions + file.deletions > 0 && <>{' '}<a href={`${url}/files`} target="_blank" rel="noreferrer">Open it on GitHub</a></>}</p>}
      {lines > 0 && (!shown ? <p className="gap"><button type="button" className="small" onClick={() => setAsked(true)}>Show {count(lines, 'line')}</button></p>
        : near ? <Lines path={file.path} hunks={hunks} notes={notes} boxes={boxes} draft={draft} locked={locked} acts={acts} />
          : <div style={{ height: 20 * lines }} />)}
    </>}
  </section>;
}, (a, b) => a.file === b.file && a.url === b.url && a.viewed === b.viewed && a.locked === b.locked && a.acts === b.acts && a.draft === b.draft
  && same(a.notes, b.notes) && same(a.boxes, b.boxes));
