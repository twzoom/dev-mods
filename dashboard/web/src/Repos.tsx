import { ago } from '../../../plugins/gh-status/hooks/gh';
import { follow } from './follow';
import { repoPath } from './routes';
import type { Repo, Session } from './state';
import { ownerConflicts } from '../../conflict';
import { changes, lastActivity, mainCi, sortRepos } from './summary';

export const ciSymbols = { passing: '✓', running: '●', failing: '✗' };

export function Repos({ repos, sessions = [], now, hash, onGo }: {
  repos: Repo[]; sessions?: Session[]; now: number; hash: string; onGo: (path: string) => void;
}) {
  if (repos.length === 0) {
    return <p className="empty">No repositories found. Put GitHub checkouts in the root folder named in ~/.dev-mods/settings.json.</p>;
  }
  return <div className="table-scroll"><table>
    <thead><tr>{['Repo', 'Main CI', 'Open PRs', 'Agents', 'Branches', 'Last activity'].map(name => <th key={name} scope="col">{name}</th>)}</tr></thead>
    <tbody>{sortRepos(repos).map(repo => {
      const address = repoPath(repo.folder) + hash;
      const ci = mainCi(repo);
      const count = changes(repo);
      const active = lastActivity(repo);
      const conflicts = ownerConflicts(repo).length;
      const agents = sessions.filter(session => session.repo === repo.folder && session.group !== 'completed');
      const asking = agents.filter(session => session.group === 'needs-input').length;
      // The whole row opens the repo; the name stays a real link for keyboards and new tabs.
      return <tr key={repo.folder} onClick={event => { if (!(event.target as Element).closest('a')) follow(event, address, onGo); }}>
        <td><a href={address} onClick={event => follow(event, address, onGo)}>{repo.folder}</a>
          {count > 0 && <span className="changes">{[repo.branch, `${count} ${count === 1 ? 'change' : 'changes'}`].filter(Boolean).join(': ')}</span>}</td>
        <td className={ci ?? 'muted'}>{ci ? `${ciSymbols[ci]} ${ci}` : repo.fetchedAt === undefined ? '—' : '— no runs'}</td>
        <td>{repo.prs?.length ?? '—'}</td>
        <td className={agents.length ? undefined : 'muted'}>{agents.length || '—'}{asking > 0 && <span className="asking"> · {asking} asking</span>}</td>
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
