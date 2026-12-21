import type { Pr, Run } from '../plugins/gh-status/types/index.d.ts';
import type { CiFix, RepoSnapshot } from './types.ts';

export type Ci = 'passing' | 'running' | 'failing';

/** How long after an automatic start a turn that begins counts as that start's. */
export const FIX_WINDOW = 5 * 60_000;

type Named = Pick<Pr, 'closes' | 'fork' | 'branch'>;

/** Whether a pull request closes an issue, or its own repository's branch names it. */
export const isFor = (pr: Named, issue: { number: number; url: string }) =>
  pr.closes.some(url => url.toLowerCase() === issue.url.toLowerCase()) || (!pr.fork && pr.branch.startsWith(`issue/${issue.number}-`));

/** The one open issue a pull request belongs to: the one it closes, or the one its own repository's branch names. */
export function issuePr(repo: Pick<RepoSnapshot, 'issues'>, pr: Named) {
  const matches = (repo.issues ?? []).filter(issue => isFor(pr, issue));
  return matches.length === 1 ? matches[0] : undefined;
}

/** The numbers of the issues of `repo` that a pull request closes, or that its own repository's branch names. */
export function prIssues(repo: { host: string; owner: string; name: string }, pr: Named): number[] {
  const prefix = `https://${repo.host}/${repo.owner}/${repo.name}/issues/`.toLowerCase();
  const numbers = pr.closes.flatMap(url => {
    const lower = url.toLowerCase();
    return lower.startsWith(prefix) && /^[1-9]\d{0,8}$/.test(lower.slice(prefix.length)) ? [Number(lower.slice(prefix.length))] : [];
  });
  const branch = !pr.fork && /^issue\/([1-9]\d{0,8})-/.exec(pr.branch);
  if (branch) numbers.push(Number(branch[1]));
  return [...new Set(numbers)];
}

/** The automatic fix of a pull request's head. */
export const fixOf = (repo: Pick<RepoSnapshot, 'ciFixes'>, pr: Pick<Pr, 'number' | 'head'>) =>
  repo.ciFixes?.find(fix => fix.pr === pr.number && fix.head === pr.head);

/** Whether the dashboard still works on a failure; the other stages leave it to the owner. */
export const isFixing = (fix?: CiFix) => fix !== undefined && ['checking', 'pending', 'held', 'starting', 'fixing'].includes(fix.stage);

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
