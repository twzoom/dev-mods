import type { Repo } from './state';

export function Repos({ repos, selected }: { repos: Repo[]; selected?: string }) {
  if (repos.length === 0) {
    return <p className="empty">No repositories found. Put GitHub checkouts in the root folder named in ~/.dev-mods/settings.json.</p>;
  }
  return <ul className="rows">{repos.map(repo => <li key={repo.folder} aria-current={repo.folder === selected || undefined}
    ref={repo.folder === selected ? row => row?.scrollIntoView({ block: 'nearest' }) : undefined}>
    <strong>{repo.folder}</strong>
    <span>{repo.host}/{repo.owner}/{repo.name}</span>
  </li>)}</ul>;
}
