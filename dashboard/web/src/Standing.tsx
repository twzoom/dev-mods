import { ago } from '../../../plugins/gh-status/hooks/gh';
import { StartUsage } from './Limits';
import { nextUp } from './next';
import type { Repo, Session, UsageState } from './state';
import type { Work } from './useWork';
import { issueKey } from './work';
import { StartButton } from './WorkRow';

export const taskName = ({ number, title }: { number: number; title: string }) => `#${number} ${title}`;
export const taskAge = (at: number, now: number) => `${ago(new Date(at).toISOString(), now)} ago`;
const NONE = 'Nothing finished yet';

/** The task a repository finished last, on one line. */
export function LastFinished({ repo, now }: { repo: Repo; now: number }) {
  const task = repo.finished?.[0];
  if (!task) return <span className="muted">{repo.finished ? NONE : '—'}</span>;
  return <span className="task" title={task.title}>
    <a href={task.url} target="_blank" rel="noreferrer">{taskName(task)}</a>
    <span className="muted">{taskAge(task.at, now)}</span></span>;
}

/** The issue to do next, or why there is none, on one line. */
export function NextLine({ repo, sessions }: { repo: Repo; sessions: Session[] }) {
  const next = nextUp(repo, sessions);
  if (!next?.issue) return <span className="task muted" title={next?.why}><span>{next?.why ?? '—'}</span></span>;
  return <span className="task" title={`${next.issue.title} · ${next.why}`}>
    <a href={next.issue.url} target="_blank" rel="noreferrer">{taskName(next.issue)}</a></span>;
}

/** Where a repository stands: what was finished last, and what to do next. */
export function Standing({ repo, sessions, work, usage, now }: {
  repo: Repo; sessions: Session[]; work: Work; usage?: UsageState; now: number;
}) {
  const next = nextUp(repo, sessions);
  return <div className="standing">
    <section className="section">
      <div className="section-head"><h2>Just finished</h2></div>
      {repo.finished?.length ? <ul className="rows">{repo.finished.map(task => <li key={task.number}>
        <div><a href={task.url} target="_blank" rel="noreferrer">{taskName(task)}</a><span className="muted">{taskAge(task.at, now)}</span></div>
      </li>)}</ul> : <p className="empty">{repo.finished ? NONE : '—'}</p>}
    </section>
    <section className="section">
      <div className="section-head"><h2>Next up</h2></div>
      {next?.issue ? <ul className="rows"><li>
        <div><a href={next.issue.url} target="_blank" rel="noreferrer">{taskName(next.issue)}</a></div>
        <div className="secondary">{next.why}</div>
        <div><StartButton repo={repo} issue={next.issue} work={work} now={now} box={issueKey(repo.folder, next.issue.number)} />
          <StartUsage usage={usage} host={work.host} now={now} /></div>
      </li></ul> : <p className="empty">{next?.why ?? '—'}</p>}
    </section>
  </div>;
}
