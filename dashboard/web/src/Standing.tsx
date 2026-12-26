import { ago } from '../../../plugins/gh-status/hooks/gh';
import { StartUsage } from './Limits';
import { nextUp } from './next';
import type { Repo, Session, UsageState } from './state';
import type { Work } from './useWork';
import { issueKey } from './work';
import { StartButton } from './WorkRow';

const name = ({ number, title }: { number: number; title: string }) => `#${number} ${title}`;
const age = (at: number, now: number) => `${ago(new Date(at).toISOString(), now)} ago`;
const NONE = 'Nothing finished yet';

/** The task a repository finished last, on one line. */
export function LastFinished({ repo, now, link = true }: { repo: Repo; now: number; link?: boolean }) {
  const task = repo.finished?.[0];
  if (!task) return <span className="muted">{repo.finished ? NONE : '—'}</span>;
  return <span className="task" title={task.title}>
    {link ? <a href={task.url} target="_blank" rel="noreferrer">{name(task)}</a> : <span>{name(task)}</span>}
    <span className="muted">{age(task.at, now)}</span></span>;
}

/** The issue to do next, or why there is none, on one line. */
export function NextLine({ repo, sessions, link = true }: { repo: Repo; sessions: Session[]; link?: boolean }) {
  const next = nextUp(repo, sessions);
  if (!next?.issue) return <span className="task muted" title={next?.why}><span>{next?.why ?? '—'}</span></span>;
  return <span className="task" title={`${next.issue.title} · ${next.why}`}>
    {link ? <a href={next.issue.url} target="_blank" rel="noreferrer">{name(next.issue)}</a> : <span>{name(next.issue)}</span>}</span>;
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
        <div><a href={task.url} target="_blank" rel="noreferrer">{name(task)}</a><span className="muted">{age(task.at, now)}</span></div>
      </li>)}</ul> : <p className="empty">{repo.finished ? NONE : '—'}</p>}
    </section>
    <section className="section">
      <div className="section-head"><h2>Next up</h2></div>
      {next?.issue ? <ul className="rows"><li>
        <div><a href={next.issue.url} target="_blank" rel="noreferrer">{name(next.issue)}</a></div>
        <div className="secondary">{next.why}</div>
        <div><StartButton repo={repo} issue={next.issue} work={work} box={issueKey(repo.folder, next.issue.number)} />
          <StartUsage usage={usage} host={work.host} now={now} /></div>
      </li></ul> : <p className="empty">{next?.why ?? '—'}</p>}
    </section>
  </div>;
}
