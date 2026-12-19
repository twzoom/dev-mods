import { useEffect, useState } from 'react';
import { Modal } from './Modal';
import type { CleanupItem, CleanupPlan, CleanupResult } from './state';

export type CleanupActions = {
  cleanupPlan: (folder: string) => Promise<CleanupPlan>;
  cleanupRun: (folder: string, ids: string[]) => Promise<CleanupResult>;
};

function Item({ item }: { item: CleanupItem }) {
  const detail = item.action === 'keep' ? item.reason : item.session ? undefined : [
    item.worktree && `worktree ${item.worktree}`,
    item.issue ? 'local and remote branch, then pulls main' : 'local branch',
  ].filter(Boolean).join(' · ');
  return <li>
    <div className="line">
      {item.session ? <><span className="path">Stopped session {item.session.name ?? '(unnamed)'}</span>
        <span className="muted">{item.session.short}</span></>
        : <span className={item.action === 'keep' ? 'path muted' : 'path'}>{item.branch}{item.pr && <> ·{' '}
          <a href={item.pr.url} target="_blank" rel="noreferrer">PR #{item.pr.number}</a> merged</>}</span>}
    </div>
    {detail && <div className="details muted">{detail}</div>}
  </li>;
}

/** What goes and what stays. Its Remove button is the confirmation and names exactly the listed items. */
export function CleanupView({ plan, lines, busy, onRemove, onClose }: {
  plan?: CleanupPlan; lines?: string[]; busy: boolean; onRemove: (ids: string[]) => void; onClose: () => void;
}) {
  const remove = plan?.items.filter(item => item.action === 'remove') ?? [];
  const kept = plan?.items.filter(item => item.action === 'keep') ?? [];
  const list = (title: string, items: CleanupItem[]) => items.length > 0 && <>
    <h3>{title} · {items.length}</h3>
    <ul className="files">{items.map(item => <Item key={item.id} item={item} />)}</ul>
  </>;
  return <>
    {lines ? <ul className="files">{lines.map((line, index) => <li key={index}>{line}</li>)}</ul> : plan && <>
      {!plan.items.length && <p className="note muted">Nothing to clean up.</p>}
      {list('Will be removed', remove)}
      {list('Kept', kept)}
    </>}
    <div className="actions end">
      <button type="button" autoFocus disabled={busy} onClick={onClose}>{lines || !remove.length ? 'Close' : 'Cancel'}</button>
      {!lines && remove.length > 0 && <button type="button" className="primary" disabled={busy}
        onClick={() => onRemove(remove.map(item => item.id))}>Remove {remove.length}</button>}
    </div>
  </>;
}

export function CleanupDialog({ folder, actions, onClose }: { folder: string; actions: CleanupActions; onClose: () => void }) {
  const [plan, setPlan] = useState<CleanupPlan>();
  const [lines, setLines] = useState<string[]>();
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    actions.cleanupPlan(folder).then(
      found => { if (current) setPlan(found); },
      (failure: Error) => { if (current) setProblem(failure.message); });
    return () => { current = false; };
  }, [folder]);

  function remove(ids: string[]) {
    setBusy(true);
    setProblem('');
    actions.cleanupRun(folder, ids).then(
      result => setLines(result.lines),
      (failure: Error) => setProblem(failure.message),
    ).finally(() => setBusy(false));
  }

  // A removal under way can't be called back, so the dialog stays to show what happened.
  return <Modal label={`Clean up · ${folder}`} onCancel={() => { if (!busy) onClose(); }}>
    {problem && <p className="note failing" role="alert">{problem}</p>}
    {!plan && !problem && <p className="note muted">Looking for leftovers…</p>}
    {busy && <p className="note muted" role="status">Removing…</p>}
    <CleanupView plan={plan} lines={lines} busy={busy} onRemove={remove} onClose={onClose} />
  </Modal>;
}
