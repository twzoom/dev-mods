import type { Pr, Run } from '../plugins/gh-status/types/index.d.ts';
import type { RepoSnapshot } from './types.ts';

export type Ci = 'passing' | 'running' | 'failing';

/** How long after an automatic start a turn that begins counts as that start's. */
export const FIX_WINDOW = 5 * 60_000;

/** The one open issue a pull request belongs to: the one it closes, or the one its own repository's branch names. */
export function issuePr(repo: Pick<RepoSnapshot, 'issues'>, pr: Pick<Pr, 'closes' | 'fork' | 'branch'>) {
  const closes = pr.closes.map(url => url.toLowerCase());
  const matches = (repo.issues ?? []).filter(issue => closes.includes(issue.url.toLowerCase())
    || (!pr.fork && pr.branch.startsWith(`issue/${issue.number}-`)));
  return matches.length === 1 ? matches[0] : undefined;
}

/** The latest run of each workflow among the default branch's fetched runs, newest first. */
function latestRuns(repo: RepoSnapshot): Run[] {
  const latest = new Map<string, Run>();
  const runs = (repo.runs ?? []).filter(run => run.branch === (repo.defaultBranch || 'main'))
    .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
  for (const run of runs) if (!latest.has(run.workflow)) latest.set(run.workflow, run);
  return [...latest.values()];
}

/** The newest run that leaves the default branch failing. */
export const failingRun = (repo: RepoSnapshot) => latestRuns(repo).find(run => run.state === 'fail');

export function mainCi(repo: RepoSnapshot): Ci | undefined {
  const states = latestRuns(repo).map(run => run.state);
  if (states.includes('fail')) return 'failing';
  if (states.includes('pending')) return 'running';
  return states.length ? 'passing' : undefined;
}
