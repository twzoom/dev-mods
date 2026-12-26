import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { offered, parsePatch } from '../../diff';
import { hasDraft, useDraft } from './Answer';
import { Confirm } from './Confirm';
import { TextBox } from './Dictate';
import { useDictating } from './dictation';
import { follow } from './follow';
import { Header, type Status } from './Header';
import { Modal } from './Modal';
import { boxKey, CommentBox, count, FileDiff, lineName, Note, Stat, typedKey, type Box, type ReviewActs } from './ReviewFile';
import { repoPath } from './routes';
import { OutdatedError, type Repo, type ReviewChange, type ReviewDraft, type ReviewNote, type ReviewSend, type ReviewState, type ReviewView, type SessionHost } from './state';
import type { WriteResult } from '../../types';
import { Toast } from './Toast';
import { over } from '../../words';

/** GitHub takes a little more, which the comments that lost their line need. */
const SUMMARY = 60_000;

export type ReviewActions = {
  open: (folder: string, number: number) => Promise<ReviewView>;
  change: (folder: string, number: number, change: ReviewChange) => Promise<ReviewState>;
  send: (folder: string, number: number, review: ReviewSend) => Promise<WriteResult>;
  resume: (folder: string, number: number, host: SessionHost) => Promise<string>;
};

/** What a push did to the draft: what the pull request got, and what became of the comments. */
export function newerText({ newer, comments }: ReviewDraft): [string, string] | undefined {
  if (!newer) return;
  const lost = comments.filter(note => note.lost).length;
  const kept = comments.length - lost;
  const lose = (number: number) => `${count(number, 'comment')} lost ${number === 1 ? 'its' : 'their'} line.`;
  return [newer.commits ? `This PR has ${count(newer.commits, 'new commit')} since you started your draft.` : 'This PR changed since you started your draft.',
    !kept ? lose(lost) : `${count(kept, 'comment')} kept ${kept === 1 ? 'its' : 'their'} line${lost ? `, ${lost} lost it` : ''}.`];
}

/** Whether what the scans say is newer than the view. `seen` is the pull request's head in the scan when the view was read. */
export const isBehind = (rev: number, seen?: string, live?: string, latest = 0) =>
  latest > rev || (seen !== undefined && live !== undefined && live !== seen);

/** Open boxes that no line and no comment of this diff has any more. */
export function strays(boxes: Box[], { files, draft }: ReviewView): Box[] {
  return boxes.filter(({ id, path, side, line, text }) => id ? !draft?.comments.some(note => note.id === id)
    : offered(parsePatch(files.find(file => file.path === path)?.patch ?? '')).get(`${side}:${line}`) !== text);
}

/** The draft's comments in the order of the diff. */
export function inOrder({ files, draft }: ReviewView): ReviewNote[] {
  const place = new Map(files.map((file, index) => [file.path, index]));
  return [...draft?.comments ?? []].sort((a, b) => (place.get(a.path) ?? files.length) - (place.get(b.path) ?? files.length) || a.line - b.line);
}

/** What the page can do with the diff as it shows it. */
export type Shown = {
  repo: Repo; number: number; view?: ReviewView; problem?: string; loading?: boolean; boxes?: Box[]; asking?: 'send' | 'discard'; acts: ReviewActs; status: Status; hash?: string;
  onGo?: (path: string) => void; onAsk?: (what?: 'send' | 'discard') => void; onReload?: () => void; onDiscard?: () => void; onSend?: (summary: string) => Promise<boolean>;
};
const noSend = () => Promise.resolve(false);
export const summaryKey = (key: string, { id }: ReviewDraft) => `${key}:${id}:summary`;
export const reviewKey = (folder: string, number: number) => `review:${folder}#${number}`;

export function ReviewScreen({ repo, number, view, problem = '', loading = false, boxes = [], asking, acts, status, hash = '', onGo = () => {}, onAsk = () => {}, onReload = () => {}, onDiscard = () => {}, onSend = noSend }: Shown) {
  const pr = repo.prs?.find(item => item.number === number);
  const main = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState<string>();
  const files = view?.files;
  useEffect(() => {
    if (!files || !main.current) return;
    const seen = new Set<string>();
    // The first file in the upper part of the window is the one being read.
    const observer = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        const path = (target as HTMLElement).dataset.path!;
        if (isIntersecting) seen.add(path); else seen.delete(path);
      }
      const first = files.find(file => seen.has(file.path));
      if (first) setCurrent(first.path);
    }, { rootMargin: '0px 0px -70% 0px' });
    for (const section of main.current.querySelectorAll('[data-path]')) observer.observe(section);
    return () => observer.disconnect();
  }, [files]);
  const byFile = useMemo(() => {
    const found = new Map<string, ReviewNote[]>();
    for (const note of view?.draft?.comments ?? []) found.set(note.path, [...found.get(note.path) ?? [], note]);
    return found;
  }, [view?.draft]);

  const home = repoPath(repo.folder) + hash;
  const crumb = <><a href={home} onClick={event => follow(event, home, onGo)}>{repo.folder}</a> / Pull requests / #{number}</>;
  const url = view?.url ?? pr?.url ?? `https://${repo.host}/${repo.owner}/${repo.name}/pull/${number}`;
  const draft = view?.draft;
  const locked = Boolean(draft?.locked || view?.problem);
  const key = reviewKey(repo.folder, number);
  const lost = view ? strays(boxes, view) : [];
  const listed = new Set(files?.map(file => file.path));
  const gone = draft?.comments.filter(note => !listed.has(note.path)) ?? [];
  const newer = draft && newerText(draft);
  const now = current && listed.has(current) ? current : files?.[0]?.path;
  return <>
    <Header crumb={crumb} back={{ address: home, label: `Back to ${repo.folder}` }} title={view?.title || pr?.title || `PR #${number}`} status={status}
      totals={<>{repo.owner}/{repo.name} · PR #{number}{view && <> · {view.branch} → {view.base} · commit {view.commit} · {count(view.changed, 'file')} · <Stat {...view} /></>}</>}>
      <a className="button" href={url} target="_blank" rel="noreferrer">Open on GitHub</a>
      {view && (draft && !draft.locked || view.problem) && <button type="button" onClick={() => onAsk('discard')}>Discard draft…</button>}
      {view && <button type="button" className="primary" disabled={!draft || locked} title={draft ? undefined : 'Comment on a line first'}
        onClick={() => onAsk('send')}>Send review{draft && ` · ${draft.comments.length}`}</button>}
    </Header>
    {!view && (problem ? <div className="empty"><p className="failing">{problem}</p><button type="button" disabled={loading} onClick={onReload}>Try again</button></div>
      : <p className="empty">Reading the diff…</p>)}
    {view && problem && <div className="bar newer"><span className="failing">{problem}</span><span className="secondary">This is the diff as it was last read.</span><span className="grow" />
      <button type="button" className="small" disabled={loading} onClick={onReload}>Try again</button></div>}
    {view?.problem && <div className="bar newer"><span className="failing">{view.problem}</span></div>}
    {draft?.locked && <div className="bar newer"><span className="asking">This review was just sent.</span>
      <span className="secondary">It can be changed once GitHub says whether it arrived.</span></div>}
    {view && !view.open && <div className="bar newer"><span className="asking">This PR is no longer open.</span>
      <span className="secondary">You can still send a review, but no agent is resumed for it.</span></div>}
    {newer && <div className="bar newer"><span className="asking">{newer[0]}</span><span className="secondary">{newer[1]}</span></div>}
    {view && <div className="review">
      <nav className="tree" aria-label="Changed files">
        <h2>Files · {view.files.length}{view.viewed.length > 0 && ` · ${view.viewed.length} viewed`}</h2>
        <ul>{view.files.map(file => {
          const seen = view.viewed.includes(file.path);
          const notes = byFile.get(file.path)?.length;
          const cut = file.path.lastIndexOf('/');
          return <li key={file.path} className={seen ? 'seen' : undefined}><button type="button" title={file.path} aria-current={file.path === now ? 'true' : undefined}
            onClick={() => [...main.current?.querySelectorAll<HTMLElement>('[data-path]') ?? []].find(item => item.dataset.path === file.path)?.scrollIntoView()}>
            <span className="mark">{seen && '✓'}</span><span>{file.path.slice(cut + 1)}{cut > 0 && <small>{file.path.slice(0, cut)}</small>}</span>
            {notes ? <em className="count badge" title={count(notes, 'comment')}>{notes}</em> : <Stat {...file} />}</button></li>;
        })}</ul>
        <p>Click a line to comment. Your draft is kept on this computer until you send or discard it.</p>
      </nav>
      <div ref={main}>
        {view.changed > view.files.length && <p className="gap">GitHub lists only {view.files.length.toLocaleString('en')} of the {view.changed.toLocaleString('en')} changed files.{' '}
          <a href={`${url}/files`} target="_blank" rel="noreferrer">Open them on GitHub</a></p>}
        {lost.map(box => <div key={boxKey(box)} className="stray"><p className="asking">{box.id ? 'This comment is no longer in the draft.' : `This line of ${box.path} is no longer in the diff.`} Copy your text before you close the box.</p>
          <CommentBox box={box} draft={key} acts={acts} /></div>)}
        {gone.map(note => <Note key={note.id} note={note} box={boxes.find(box => box.id === note.id)} draft={key} locked={locked} acts={acts} />)}
        {view.files.map(file => <FileDiff key={file.path} file={file} url={url} notes={byFile.get(file.path) ?? []} boxes={boxes.filter(box => box.id ? byFile.get(file.path)?.some(note => note.id === box.id) : box.path === file.path && !lost.includes(box))}
          viewed={view.viewed.includes(file.path)} draft={key} locked={locked} acts={acts} />)}
      </div>
    </div>}
    {view && draft && asking === 'send' && <SendDialog repo={repo} number={number} view={view} draft={key} waits={boxes.some(box => hasDraft(typedKey(key, box)))} onSend={onSend} onCancel={() => onAsk()} />}
    {view && asking === 'discard' && <Confirm answer="Discard" onAnswer={confirmed => { onAsk(); if (confirmed) onDiscard(); }}
      question={view.problem ? 'Start a new draft for this PR? The file that can\'t be read is kept under another name.'
        : `Discard your draft with ${count(draft?.comments.length ?? 0, 'comment')}? This can't be undone.`} />}
  </>;
}

function SendDialog({ repo, number, view, draft, waits, onSend, onCancel }: {
  repo: Repo; number: number; view: ReviewView; draft: string; waits: boolean; onSend: (summary: string) => Promise<boolean>; onCancel: () => void;
}) {
  // Of this draft only, so that the next review of the pull request starts without it.
  const spoken = summaryKey(draft, view.draft!);
  const [summary, setSummary, clear] = useDraft(spoken, view.draft!.summary);
  const [busy, setBusy] = useState(false);
  const dictating = useDictating(spoken);
  const notes = inOrder(view);
  return <Modal label={`Send this review to PR #${number}?`} onCancel={() => { if (!busy) onCancel(); }}>
    <p className="note secondary">Posts one Comment review on {repo.host}{repo.viewer && ` as ${repo.viewer}`}.{view.open && ' The agent sees it when you resume it.'}</p>
    {waits && <p className="note asking">A comment box is still open. What you typed there is not added yet, so it does not go along.</p>}
    <h3>Comments · {notes.length}</h3>
    <ul className="files picks">{notes.map(note => <li key={note.id}><div className="line"><span className="path">{note.body}
      <small>{note.path} · {lineName(note)}{note.lost && <span className="asking"> · changed since, so it goes into the summary</span>}</small></span></div></li>)}</ul>
    <h3>Summary (optional)</h3>
    <TextBox id={spoken} rows={3} value={summary} maxLength={SUMMARY} label="Summary (optional)" placeholder="What the agent should know about the whole change" onText={setSummary} />
    <div className="actions end"><button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      <button type="button" className="primary" disabled={busy || dictating || over(summary, SUMMARY) > 0} onClick={() => { setBusy(true); void onSend(summary).then(sent => { if (sent) clear(); }); }}>{busy ? 'Sending…' : 'Send review'}</button></div>
  </Modal>;
}

/** The diff of a pull request, with the owner's draft on it. */
export function Review({ repo, number, status, actions, sending = false, hash = '', onGo, onSent }: {
  repo: Repo; number: number; status: Status; actions: ReviewActions; sending?: boolean; hash?: string; onGo: (path: string) => void;
  /** After GitHub took the review. */
  onSent: (message: string) => void;
}) {
  const { folder } = repo;
  const [view, setView] = useState<ReviewView>();
  const [problem, setProblem] = useState('');
  const [failure, setFailure] = useState('');
  const [loading, setLoading] = useState(false);
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [asking, setAsking] = useState<'send' | 'discard' | undefined>(sending ? 'send' : undefined);
  const live = repo.fetchedAt === undefined ? undefined : repo.prs?.find(item => item.number === number)?.head ?? '';
  const latest = repo.reviews?.find(item => item.pr === number)?.rev;
  const now = useRef({ view, live });
  now.current = { view, live };
  const turn = useRef(0);
  const seen = useRef<string>(undefined);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    seen.current = now.current.live;
    setLoading(true);
    try {
      const next = await actions.open(folder, number);
      if (mine !== turn.current) return;
      // A change that was answered in the meantime knows more of the draft.
      setView(shown => shown?.head === next.head && shown.rev > next.rev ? shown : next);
      setProblem('');
    } catch (error) { if (mine === turn.current) setProblem((error as Error).message); }
    finally { if (mine === turn.current) setLoading(false); }
  }, [folder, number]);
  useEffect(() => { void load(); return () => { turn.current++; }; }, [load]);

  // What is typed or about to be sent stays on the diff it was meant for.
  useEffect(() => { if (asking === 'send' && view && (!view.draft || view.draft.locked || view.problem)) setAsking(undefined); }, [asking, view]);
  const held = boxes.length > 0 || asking !== undefined;
  useEffect(() => {
    if (!view || held || loading) return;
    seen.current ??= live;
    if (isBehind(view.rev, seen.current, live, latest)) void load();
  }, [view, held, live, latest]);

  const change = useCallback(async (what: ReviewChange): Promise<boolean> => {
    setFailure('');
    try {
      const next = await actions.change(folder, number, what);
      if (next.head !== now.current.view?.head) void load();
      else setView(shown => shown && next.rev >= shown.rev ? { ...shown, draft: undefined, problem: undefined, ...next } : shown);
      return true;
    } catch (error) {
      setFailure((error as Error).message);
      if (error instanceof OutdatedError) await load();
      return false;
    }
  }, [folder, number, load]);

  // The same object all along, so that typing or a change of one file does not draw the others again.
  const acts = useMemo((): ReviewActs => ({
    add: ({ path, side, line }, body) => change({ type: 'add', head: now.current.view!.head, path, side, line, body }),
    edit: ({ id, rev }, body) => change({ type: 'edit', id, rev, body }),
    remove: ({ id, rev }) => change({ type: 'remove', id, rev }),
    viewed: (path, on) => change({ type: 'viewed', head: now.current.view!.head, path, on }),
    open: box => setBoxes(all => all.some(other => boxKey(other) === boxKey(box)) ? all : [...all, box]),
    close: box => {
      setBoxes(all => all.filter(other => boxKey(other) !== boxKey(box)));
      // The keyboard goes on where the box was.
      requestAnimationFrame(() => [...document.querySelectorAll<HTMLElement>('[data-path]')].find(item => item.dataset.path === box.path)
        ?.querySelector<HTMLElement>(`[data-at="${box.side}:${box.line}"] button`)?.focus({ preventScroll: true }));
    },
  }), [change]);

  async function send(summary: string) {
    setFailure('');
    let message: string;
    try {
      const result = await actions.send(folder, number, { head: view!.head, rev: view!.rev, summary });
      if (result.ok) { onSent(result.message); return true; }
      ({ message } = result);
    } catch (error) { ({ message } = error as Error); }
    setFailure(message);
    // Trying to send counts as a change of the draft.
    await load();
    setAsking(undefined);
    return false;
  }

  return <>
    <ReviewScreen repo={repo} number={number} view={view} problem={problem} loading={loading} boxes={boxes} asking={asking} acts={acts} status={status} hash={hash} onGo={onGo}
      onAsk={setAsking} onReload={() => void load()} onSend={send}
      onDiscard={() => void change({ type: 'discard', rev: view!.rev }).then(done => { if (done) setBoxes(all => all.filter(box => !box.id)); })} />
    <Toast failure={failure} />
  </>;
}
