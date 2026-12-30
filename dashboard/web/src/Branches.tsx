import { useState } from 'react';
import { ago, DEFAULTS } from '../../../plugins/gh-status/hooks/gh';
import { readyPrs } from '../../queue';
import { Confirm } from './Confirm';
import type { ActivityLine, Repo } from './state';

export type ReadyActions = {
  mergeReady: (folder: string, prs: { number: number; head: string }[]) => Promise<string>;
  stopMergeReady: (folder: string) => Promise<string>;
};

/** Merge ready: the button that asks, or the run under way with Stop. */
export function useMergeReady(repo: Repo, actions: ReadyActions, onNote: (note: string) => void, onFailure: (failure: string) => void) {
  const [asking, setAsking] = useState<ReturnType<typeof readyPrs>>();
  const [busy, setBusy] = useState(false);
  const ready = readyPrs(repo);
  const run = repo.mergeRun;

  async function send(request: () => Promise<string>) {
    setBusy(true);
    onFailure('');
    try { onNote(await request()); }
    catch (problem) { onNote(''); onFailure((problem as Error).message); }
    finally { setBusy(false); }
  }

  const start = (prs: typeof ready) => send(() =>
    actions.mergeReady(repo.folder, prs.map(({ number, head }) => ({ number, head: head ?? '' }))));
  const stop = () => send(() => actions.stopMergeReady(repo.folder));

  const control = run ? <>
    <span className="running">Merge ready · #{run.queue[0]} {run.step}{run.queue.length > 1 && ` · then ${run.queue.slice(1).map(number => `#${number}`).join(', ')}`}</span>
    <button type="button" className="small" disabled={busy || run.stopping} onClick={stop}>{run.stopping ? 'Stopping…' : 'Stop'}</button>
  </> : ready.length > 0 && <button type="button" className="small" disabled={busy} onClick={() => setAsking(ready)}
    title="Merge the ready merge:manual pull requests one at a time">Merge ready · {ready.length}</button>;

  const many = asking && asking.length > 1;
  const dialog = asking && <Confirm answer={many ? `Merge ${asking.length} PRs` : 'Merge 1 PR'}
    question={`${DEFAULTS.mergeMethod[0].toUpperCase()}${DEFAULTS.mergeMethod.slice(1)} merge ${many ? 'these, one at a time in this order' : 'this'}: `
      + `${asking.map(pr => `#${pr.number} "${pr.title}"`).join(', ')}? ${many ? 'Each' : 'It'} is brought up to date with `
      + `${repo.defaultBranch ?? 'main'} and has to pass its checks first. Merged branches are deleted.`}
    onAnswer={confirmed => {
      setAsking(undefined);
      if (confirmed) void start(asking);
    }} />;
  return { control, dialog, ask: () => setAsking(ready), start, stop };
}

/** Which branches are being brought up to date, and why others are not. */
export function BranchUpdates({ repo }: { repo: Repo }) {
  const { updating, held = [], pull = [] } = repo.keeping ?? {};
  const base = repo.defaultBranch ?? 'main';
  const count = held.length + pull.length + (updating ? 1 : 0);
  if (!count) return null;
  return <section className="section">
    <div className="section-head"><h2>Branch updates · {count}</h2></div>
    <ul className="rows">
      {updating && <li><div><span className="running">Updating</span>{updating}</div></li>}
      {held.map(({ branch, pr, reason }) => <li key={pr}>
        <div><span className="muted">Behind {base}</span>#{pr} · {branch}</div><div className="details secondary">not updated: {reason}</div>
      </li>)}
      {pull.map(({ branch, pr }) => <li key={pr}>
        <div><span className="changed">Pull</span>#{pr} · {branch}</div>
        <div className="details secondary">updated on GitHub; pull on the other machine</div>
      </li>)}
    </ul>
  </section>;
}

function what({ kind, via, branch, pr, error, issue, host, merged }: ActivityLine, base: string) {
  if (kind === 'agent-stop' && via === 'complete') {
    return `Stopped ${host === 'codex' ? 'Codex' : 'Claude'}${issue ? ` on #${issue}` : ''}: complete, with nothing left for you${error ? `; ${error}` : ''}`;
  }
  if (kind === 'agent-stop') {
    return `Stopped ${host === 'codex' ? 'Codex' : 'Claude'} on #${issue}: PR #${pr} ${merged ? 'merged' : 'closed'}${error ? `; ${error}` : ''}`;
  }
  if (kind === 'merge') return `Merged #${pr}${via === 'merge-ready' ? ' with Merge ready' : ''}`;
  if (kind === 'stopped') return `Merge ready stopped at #${pr}: ${error}`;
  if (kind === 'held') return `Did not update ${branch} (#${pr}) with ${base}: ${error}`;
  return `Updated ${branch} (#${pr}) with ${base}${via === 'github' ? ' on GitHub' : ''}${error ? `; ${error}` : ''}`;
}

/** What the dashboard updated and merged, newest first. */
export function ActivitySection({ repo, now }: { repo: Repo; now: number }) {
  if (!repo.activity?.length) return null;
  return <section className="section">
    <div className="section-head"><h2>Activity</h2></div>
    <ul className="rows">{repo.activity.map(line => <li key={`${line.at} ${line.kind} ${line.pr} ${line.host}`}>
      <div><span className={line.kind === 'stopped' || line.error ? 'failing' : undefined}>{what(line, repo.defaultBranch ?? 'main')}</span>
        {line.commit && <a href={`https://${repo.host}/${repo.owner}/${repo.name}/commit/${line.commit}`} target="_blank" rel="noreferrer">
          {line.commit.slice(0, 7)}</a>}
        <span className="muted">{ago(new Date(line.at).toISOString(), now)} ago</span></div>
    </li>)}</ul>
  </section>;
}
