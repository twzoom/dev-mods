import { useContext, useState, type ReactNode } from 'react';
import { ago } from '../../../plugins/gh-status/hooks/gh';
import { readyPrs } from '../../queue';
import { useMergeReady, type ReadyActions } from './Branches';
import { follow } from './follow';
import { Menu } from './Menu';
import { held, nextUp } from './next';
import { ViewContext } from './phone';
import { repoPath } from './routes';
import { taskAge, taskName } from './Standing';
import type { Repo, Session } from './state';
import { changes, ciSymbols, lastActivity, mainCi } from './summary';
import type { Work } from './useWork';
import { inStage, matches, underWay, type WorkItem } from './work';
import { ClearEnded, WorkRow } from './WorkRow';

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const sentence = (text: string) => text[0].toUpperCase() + text.slice(1);

/** Whether nothing is under way or waiting in a repo, so that its card stands after the others. */
export const isQuiet = (repo: Repo, items: WorkItem[]) => repo.fetchedAt !== undefined && items.every(item => item.stage === 'done');

/** A repository on Home: what is under way, the issue to do next, the other issues and what was finished last. */
export function RepoCard({ repo, items, sessions, work, actions, now, row, text = '', hash, onGo, onSession }: {
  repo: Repo; items: WorkItem[]; sessions: Session[]; work: Work; actions: ReadyActions; now: number;
  /** The row that the address or a click leads to. */
  row?: string; text?: string; hash: string; onGo: (path: string) => void; onSession: (folder: string) => void;
}) {
  const { narrow } = useContext(ViewContext);
  const [issuesOpen, setIssuesOpen] = useState<boolean>();
  const [doneOpen, setDoneOpen] = useState<boolean>();
  const ready = useMergeReady(repo, actions, work.setNote, work.setFailure);
  // The name of the repo finds all of it, as if there were no filter.
  const filter = repo.folder.toLowerCase().includes(text.trim().toLowerCase()) ? '' : text;
  const found = filter ? items.filter(item => matches(item, filter)) : items;
  if (filter && !found.length) return null;

  const next = nextUp(repo, sessions);
  const waiting = inStage(found, 'todo');
  const suggested = waiting.find(item => item.issue!.number === next?.issue?.number);
  /** The rest, those that can start first and each with what holds it up. */
  const others = waiting.filter(item => item !== suggested).map(item => ({ item, reason: held(repo, sessions, item.issue!) }))
    .sort((a, b) => Number(Boolean(a.reason)) - Number(Boolean(b.reason)));
  const done = inStage(found, 'done');
  // A finished task whose agent is still listed has that agent's row.
  const tasks = filter ? [] : (repo.finished ?? []).filter(task => !done.some(item => item.number === task.number));
  const last = filter ? undefined : repo.finished?.[0];

  const address = repoPath(repo.folder) + hash;
  const link = (to: string, label: ReactNode, className?: string, title?: string) =>
    <a className={className} title={title} href={to} onClick={event => follow(event, to, onGo)}>{label}</a>;
  const show = (item: WorkItem, more: { hint?: string; suggested?: boolean } = {}) =>
    <WorkRow key={item.key} item={item} now={now} work={work} onHome named={item.key === row} hash={hash} onGo={onGo} {...more} />;
  const has = (list: WorkItem[]) => list.some(item => item.key === row);
  const showIssues = others.length > 0 && (Boolean(filter) || (issuesOpen ?? has(others.map(({ item }) => item))));
  const showDone = (done.length > 0 || tasks.length > 0) && (Boolean(filter) || (doneOpen ?? has(done)));

  const ci = mainCi(repo), count = changes(repo), active = lastActivity(repo);
  const { batch } = repo;
  const batching = batch && !batch.stopped && !batch.finished;
  const facts = [
    ci && <span key="ci" className={ci}>{ciSymbols[ci]} CI {ci}</span>,
    count > 0 && <span key="changes">{link(address, `${repo.branch ? `${repo.branch}: ` : ''}${plural(count, 'change')}`, 'changed', 'Commit or push them on the repo screen')}</span>,
    batching && <span key="batch">{link(address, `Batch: ${batch.issues.filter(issue => issue.state === 'merged').length} of ${batch.issues.length} merged`, 'running', 'Show the order of the batch')}</span>,
    repo.flightError && <span key="flights" className="running" title={repo.flightError}>branch check failed</span>,
    repo.stale && <span key="stale" className="running">GitHub refresh failed; showing the last data</span>,
    repo.fetchedAt === undefined ? <span key="wait" className="muted">Waiting for GitHub…</span>
      : active && <span key="active" className="muted">active {ago(active, now)} ago</span>,
  ];
  const tools = <>
    <button type="button" className="small" title={`Start an agent in ${repo.folder} without an issue`} onClick={() => onSession(repo.folder)}>New session</button>
    {!batching && (repo.issues?.length ?? 0) > 1 && <button type="button" className="small" title="Pick issues that run together or one after another"
      onClick={() => onGo(`${repoPath(repo.folder)}?pick=batch${hash}`)}>Start batch</button>}
    {link(address, 'Open repo', 'button small', 'Changes on main, branches, CI, setup and a search over all issues')}
  </>;

  const under = underWay(found);
  return <section className="repo-block" aria-label={repo.folder}>
    <div className="repo-head">
      <h2>{link(address, repo.folder)}</h2>
      <div className="facts">{facts}</div>
      <div className="section-actions">
        {/* A single ready pull request has Merge on its row. */}
        {(repo.mergeRun || readyPrs(repo).length > 1) && ready.control}
        {narrow ? <Menu label={`More for ${repo.folder}`} title={repo.folder}>{tools}</Menu> : tools}
      </div>
    </div>
    {(under.length > 0 || suggested) && <ul className="rows">
      {under.map(item => show(item))}
      {suggested && show(suggested, { suggested: true, hint: next!.why })}
    </ul>}
    <div className="repo-foot">
      {!next?.issue && !filter && next && <span className="muted">{next.why}</span>}
      {others.length > 0 && <button type="button" className="fold" aria-expanded={showIssues} onClick={() => setIssuesOpen(!showIssues)}>
        {plural(others.length, suggested ? 'more issue' : 'issue')} not started</button>}
      {(done.length > 0 || tasks.length > 0) && <button type="button" className="fold" aria-expanded={showDone} onClick={() => setDoneOpen(!showDone)}>
        {last ? <>Last finished: {taskName(last)} <span className="muted">{taskAge(last.at, now)}</span></> : `Finished · ${done.length}`}</button>}
    </div>
    {showIssues && <ul className="rows" aria-label={`Issues not started in ${repo.folder}`}>
      {others.map(({ item, reason }) => show(item, { hint: reason && sentence(reason) }))}</ul>}
    {showDone && <>
      <ul className="rows" aria-label={`Finished in ${repo.folder}`}>
        {tasks.map(task => <li key={task.url}><div><a href={task.url} target="_blank" rel="noreferrer">{taskName(task)}</a>
          <span className="muted">{taskAge(task.at, now)}</span></div></li>)}
        {done.map(item => show(item))}
      </ul>
      <p className="note finished-foot"><ClearEnded items={done} work={work} /><a href={`https://${repo.host}/${repo.owner}/${repo.name}/issues?q=${encodeURIComponent('is:issue is:closed')}`} target="_blank" rel="noreferrer">All closed issues on GitHub</a></p>
    </>}
    {ready.dialog}
  </section>;
}
