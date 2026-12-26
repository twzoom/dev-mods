import { useState } from 'react';
import { Confirm } from './Confirm';
import { TextBox } from './Dictate';
import { useDictating } from './dictation';
import { Modal } from './Modal';
import type { ChangedFile, Changes, CommitRequest, Repo, WriteResult } from './state';

export type ChangeActions = {
  changes: (folder: string) => Promise<Changes>;
  commit: (folder: string, request: CommitRequest) => Promise<WriteResult>;
  push: (folder: string, head: string) => Promise<WriteResult>;
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function Diff({ file }: { file: ChangedFile }) {
  if (file.binary) return <p className="note muted">Binary file</p>;
  if (!file.diff) return <p className="note muted">No text to show</p>;
  return <>
    <pre className="diff">{file.diff.split('\n').map((line, index) => <span key={index}
      className={line.startsWith('+') ? 'passing' : line.startsWith('-') ? 'failing' : undefined}>{line + '\n'}</span>)}</pre>
    {file.truncated && <p className="note muted">The rest of this diff is left out.</p>}
  </>;
}

/** The ticked files and the message. Ticked files that may hold secrets ask a second time. */
export function useCommit(listed: Changes, onCommit: (request: CommitRequest) => void) {
  // Untracked files start unticked.
  const [ticked, setTicked] = useState(() => new Set(listed.files.filter(file => file.state !== 'untracked' && !file.secret)
    .map(file => file.path)));
  const [message, setMessage] = useState('');
  const [asking, setAsking] = useState(false);
  const files = listed.files.filter(file => ticked.has(file.path));
  const secrets = files.filter(file => file.secret).map(file => file.path);
  const send = () => onCommit({ head: listed.head, files: files.map(file => file.path), message, secrets });
  return {
    ticked, message, setMessage, count: files.length, ready: files.length > 0 && message.trim() !== '',
    toggle: (path: string) => setTicked(current => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    }),
    submit: () => secrets.length ? setAsking(true) : send(),
    confirm: asking ? <Confirm question={`Commit these files that may hold secrets? ${secrets.join(', ')}`} answer="Commit anyway"
      onAnswer={confirmed => { setAsking(false); if (confirmed) send(); }} /> : null,
  };
}

function CommitForm({ folder, listed, busy, onCommit, onCancel }: {
  folder: string; listed: Changes; busy: boolean; onCommit: (request: CommitRequest) => void; onCancel: () => void;
}) {
  const form = useCommit(listed, onCommit);
  const spoken = `commit:${folder}`;
  const dictating = useDictating(spoken);
  const [open, setOpen] = useState<string>();
  return <>
    <ul className="files">{listed.files.map(file => <li key={file.path}>
      <div className="line">
        <label className="tap"><input type="checkbox" aria-label={file.path} checked={form.ticked.has(file.path)} onChange={() => form.toggle(file.path)} /></label>
        <span className="path">{file.path}</span>
        {file.secret && <span className="failing">may hold a secret</span>}
        <span className="muted">{file.state}</span>
        <button type="button" className="small" aria-expanded={open === file.path}
          onClick={() => setOpen(open === file.path ? undefined : file.path)}>{open === file.path ? 'Hide diff' : 'Diff'}</button>
      </div>
      {open === file.path && <Diff file={file} />}
    </li>)}</ul>
    {listed.more > 0 && <p className="note muted">{plural(listed.more, 'more file')} not shown. Commit them in a terminal.</p>}
    <TextBox id={spoken} rows={3} label="Commit message" placeholder="Commit message" value={form.message} onText={form.setMessage} />
    <div className="actions end">
      <button type="button" onClick={onCancel}>Cancel</button>
      <button type="button" className="primary" disabled={busy || dictating || !form.ready} onClick={form.submit}>
        Commit {plural(form.count, 'file')}</button>
    </div>
    {form.confirm}
  </>;
}

export function CommitDialog({ folder, listed, problem, busy, onCommit, onCancel }: {
  folder: string; listed?: Changes; problem?: string; busy: boolean;
  onCommit: (request: CommitRequest) => void; onCancel: () => void;
}) {
  return <Modal label={`Commit on main · ${folder}`} onCancel={onCancel}>
    {problem && <p className="note failing" role="alert">{problem}</p>}
    {listed ? <CommitForm key={listed.head} folder={folder} listed={listed} busy={busy} onCommit={onCommit} onCancel={onCancel} /> : <>
      {!problem && <p className="note muted">Reading the changes…</p>}
      <div className="actions end"><button type="button" autoFocus onClick={onCancel}>Cancel</button></div>
    </>}
  </Modal>;
}

/** Push asks first. */
export function usePush(ahead: number, onPush: () => void) {
  const [asking, setAsking] = useState(false);
  return {
    ask: () => setAsking(true),
    dialog: asking ? <Confirm question={`Push ${plural(ahead, 'commit')} to origin/main?`} answer="Push"
      onAnswer={confirmed => { setAsking(false); if (confirmed) onPush(); }} /> : null,
  };
}

/** The main checkout's uncommitted files and unpushed commits. Nothing to do, nothing shown. */
export function ChangesSection({ repo, actions, onNote, onFailure }: {
  repo: Repo; actions: ChangeActions; onNote: (note: string) => void; onFailure: (failure: string) => void;
}) {
  const [dialog, setDialog] = useState<{ listed?: Changes; problem?: string }>();
  const [busy, setBusy] = useState(false);
  const pushing = usePush(repo.ahead ?? 0, () => void push());

  async function push() {
    setBusy(true);
    onNote('Pushing…');
    onFailure('');
    try {
      const result = await actions.push(repo.folder, repo.revision ?? '');
      onNote(result.ok ? result.message : '');
      if (!result.ok) onFailure(result.message);
    } catch (problem) {
      onNote('');
      onFailure((problem as Error).message);
    } finally { setBusy(false); }
  }

  function open() {
    setDialog({});
    // A dialog closed meanwhile stays closed.
    actions.changes(repo.folder).then(
      listed => setDialog(current => current && { listed }),
      (problem: Error) => setDialog(current => current && { problem: problem.message }));
  }

  async function commit(request: CommitRequest) {
    setBusy(true);
    try {
      const result = await actions.commit(repo.folder, request);
      // A refused commit keeps the dialog, so the typed message is not lost.
      if (result.ok) { setDialog(undefined); onNote(result.message); onFailure(''); }
      else setDialog(current => current && { ...current, problem: result.message });
    } catch (problem) {
      setDialog(current => current && { ...current, problem: (problem as Error).message });
    } finally { setBusy(false); }
  }

  if (!repo.dirty && !repo.ahead) return null;
  return <section className="section">
    <div className="section-head"><h2>Changes on main</h2></div>
    {repo.branch !== 'main' ? <p className="empty">{repo.folder} is on {repo.branch ?? 'no branch'}, not main</p>
      : <div className="bar">
        {!!repo.dirty && <span className="changed">{plural(repo.dirty, 'file')} changed</span>}
        {!!repo.ahead && <span className="secondary">↑{repo.ahead} to push</span>}
        {!!repo.behind && <span className="secondary">↓{repo.behind} behind</span>}
        <span className="grow" />
        {!!repo.dirty && <button type="button" className="small" disabled={busy} onClick={open}>Commit…</button>}
        {!!repo.ahead && <button type="button" className="small" disabled={busy} onClick={pushing.ask}>Push</button>}
      </div>}
    {dialog && <CommitDialog folder={repo.folder} listed={dialog.listed} problem={dialog.problem} busy={busy}
      onCommit={request => void commit(request)} onCancel={() => setDialog(undefined)} />}
    {pushing.dialog}
  </section>;
}
