import { useContext } from 'react';
import { ago } from '../../../plugins/gh-status/hooks/gh';
import { follow } from './follow';
import { ViewContext } from './phone';
import { repoPath } from './routes';
import { LastFinished, NextLine } from './Standing';
import type { Repo, Session } from './state';
import { ownerConflicts } from '../../conflict';
import { changes, lastActivity, mainCi, sortRepos } from './summary';

export const ciSymbols = { passing: '✓', running: '●', failing: '✗' };

function agentsIn(repo: Repo, sessions: Session[]) {
  const open = sessions.filter(session => session.repo === repo.folder && session.group !== 'completed');
  return { agents: open.length, asking: open.filter(session => session.group === 'needs-input').length };
}
const plural = (count: number, word: string, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;
const changesText = (repo: Repo) => [repo.branch, plural(changes(repo), 'change')].filter(Boolean).join(': ');

/** A repository on a phone: the same facts as its row in the table, and all of it opens the repo. */
function Card({ repo, sessions, now, hash, onGo }: { repo: Repo; sessions: Session[]; now: number; hash: string; onGo: (path: string) => void }) {
  const address = repoPath(repo.folder) + hash;
  const ci = mainCi(repo), active = lastActivity(repo), { agents, asking } = agentsIn(repo, sessions);
  const conflicts = ownerConflicts(repo).length;
  return <a className="repo-card" href={address} onClick={event => follow(event, address, onGo)}>
    <strong>{repo.folder}</strong>
    <span><span className={ci ?? 'muted'}>{ci ? `${ciSymbols[ci]} ${ci}` : repo.fetchedAt === undefined ? 'waiting for GitHub' : 'no runs'}</span>
      {active && <span className="muted"> · {ago(active, now)} ago</span>}</span>
    <span className="facts">
      {repo.prs && <span>{plural(repo.prs.length, 'PR')}</span>}
      <span>{plural(agents, 'agent')}</span>
      {asking > 0 && <span className="asking">{asking} asking</span>}
      {repo.flights && <span className={conflicts ? 'failing' : undefined}>{plural(repo.flights.branches.length, 'branch', 'branches')}{conflicts > 0 && ` · ${plural(conflicts, 'conflict')}`}</span>}
      {repo.flightError && <span className="running">branch check failed</span>}
      {changes(repo) > 0 && <span className="changed">{changesText(repo)}</span>}
    </span>
    <span className="standing-line"><span className="muted">Last finished</span><LastFinished repo={repo} now={now} link={false} /></span>
    <span className="standing-line"><span className="muted">Next up</span><NextLine repo={repo} sessions={sessions} link={false} /></span>
  </a>;
}

export function Repos({ repos, sessions = [], now, hash, onGo }: {
  repos: Repo[]; sessions?: Session[]; now: number; hash: string; onGo: (path: string) => void;
}) {
  const { narrow } = useContext(ViewContext);
  if (repos.length === 0) {
    return <p className="empty">No repositories found. Put GitHub checkouts in the root folder named in ~/.dev-mods/settings.json.</p>;
  }
  if (narrow) return <ul className="repo-cards">{sortRepos(repos).map(repo => <li key={repo.folder}><Card repo={repo} sessions={sessions} now={now} hash={hash} onGo={onGo} /></li>)}</ul>;
  return <div className="table-scroll"><table className="repos">
    <thead><tr>{['Repo', 'Last finished', 'Next up', 'Main CI', 'Open PRs', 'Agents', 'Branches', 'Last activity'].map(name => <th key={name} scope="col">{name}</th>)}</tr></thead>
    <tbody>{sortRepos(repos).map(repo => {
      const address = repoPath(repo.folder) + hash;
      const ci = mainCi(repo);
      const count = changes(repo);
      const active = lastActivity(repo);
      const conflicts = ownerConflicts(repo).length;
      const { agents, asking } = agentsIn(repo, sessions);
      // The whole row opens the repo; the name stays a real link for keyboards and new tabs.
      return <tr key={repo.folder} onClick={event => { if (!(event.target as Element).closest('a')) follow(event, address, onGo); }}>
        <td><a href={address} onClick={event => follow(event, address, onGo)}>{repo.folder}</a>
          {count > 0 && <span className="changes">{changesText(repo)}</span>}</td>
        <td><LastFinished repo={repo} now={now} /></td>
        <td><NextLine repo={repo} sessions={sessions} /></td>
        <td className={ci ?? 'muted'}>{ci ? `${ciSymbols[ci]} ${ci}` : repo.fetchedAt === undefined ? '—' : '— no runs'}</td>
        <td>{repo.prs?.length ?? '—'}</td>
        <td className={agents ? undefined : 'muted'}>{agents || '—'}{asking > 0 && <span className="asking"> · {asking} asking</span>}</td>
        <td className={conflicts ? 'failing' : undefined} title={repo.flightError}>
          {repo.flights?.branches.length ?? '—'}
          {conflicts > 0 && ` · ${conflicts} conflict${conflicts === 1 ? '' : 's'}`}
          {repo.flightError && <span className="running"> · check failed</span>}
        </td>
        <td className="muted">{active ? `${ago(active, now)} ago` : '—'}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}
