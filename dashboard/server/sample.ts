import { mergeStatus } from '../../plugins/gh-status/hooks/gh.ts';
import type { Pr, Run } from '../../plugins/gh-status/types/index.d.ts';
import type { RepoSnapshot, WorkIssue } from '../types.ts';
import type { Actions } from './http.ts';
import type { Repo } from './repos.ts';

export const sampleRepos: Repo[] = [
  { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' },
  { folder: 'garden', host: 'github.com', owner: 'example', name: 'garden' },
  { folder: 'workbench', host: 'github.com', owner: 'example', name: 'workbench' },
];

export const sampleBudgets = { 'github.com': { core: { remaining: 4250, limit: 5000, reset: 0 } } };

/** Made-up pages of each repository, with times relative to `now`. */
export function sampleSnapshot(now: number): RepoSnapshot[] {
  const at = (minutes: number) => new Date(now - minutes * 60000).toISOString();
  const url = (repo: Repo, path: string) => `https://github.com/${repo.owner}/${repo.name}/${path}`;
  const run = (repo: Repo, id: number, branch: string, state: Run['state'], minutes: number): Run => ({
    id, workflow: 'Tests', title: 'Tests', branch, state, createdAt: at(minutes + 2), startedAt: at(minutes + 2),
    updatedAt: at(minutes), status: state === 'pending' ? 'in_progress' : 'completed', url: url(repo, `actions/runs/${id}`),
  });
  const pr = (repo: Repo, number: number, title: string, branch: string, minutes: number, more: Partial<Pr> = {}) => {
    const row: Pr = { number, title, branch, updatedAt: at(minutes), head: `sample-${number}`, author: 'sample',
      isDraft: false, url: url(repo, `pull/${number}`), review: '', checks: 'pass', fork: false, failures: [],
      conflicts: false, behind: false, mergeState: 'CLEAN', closes: [], labels: ['merge:auto'], ...more };
    return { ...row, merge: mergeStatus(row) };
  };
  const issue = (repo: Repo, number: number, title: string, labels: string[], minutes: number,
    more: Partial<WorkIssue> = {}): WorkIssue => ({ number, title, labels, updatedAt: at(minutes), createdAt: at(minutes),
    url: url(repo, `issues/${number}`), assignees: [], milestone: '', status: '', inWork: false, notes: [], ...more });
  const page = (repo: Repo, more: Partial<RepoSnapshot>): RepoSnapshot => ({ ...repo, branch: 'main',
    defaultBranch: 'main', ahead: 0, behind: 0, dirty: 0, branches: ['main'], fetchedAt: now, stale: false, ...more });
  const [atlas, garden, workbench] = sampleRepos;
  return [
    page(atlas, {
      runs: [run(atlas, 1, 'main', 'fail', 180)],
      prs: [pr(atlas, 3, 'Draw the coastline', 'issue/2-coastline', 200, { mergeState: 'UNKNOWN' })],
      issues: [issue(atlas, 2, 'Draw the coastline', ['model:balanced'], 200, { inWork: true, notes: ['PR #3'] })],
    }),
    page(garden, {
      runs: [run(garden, 2, 'issue/7-seed-list', 'pending', 2), run(garden, 3, 'main', 'pass', 1440)],
      prs: [
        pr(garden, 8, 'Add the watering schedule', 'issue/6-watering', 30, { labels: ['merge:manual'] }),
        pr(garden, 10, 'Import the seed list', 'issue/7-seed-list', 2,
          { isDraft: true, checks: 'fail', failures: ['Tests'] }),
      ],
      issues: [
        issue(garden, 4, 'Export the planting calendar', ['model:balanced+plan', 'merge:manual'], 4000,
          { milestone: 'Spring', notes: [], coding: { tier: 'balanced', label: 'model:balanced+plan', plan: 'approved' } }),
        issue(garden, 7, 'Import the seed list', ['model:balanced', 'merge:auto'], 2, { inWork: true, notes: ['PR #10'] }),
        issue(garden, 9, 'Fix the season picker on small screens', ['merge:auto'], 3000),
      ],
    }),
    page(workbench, {
      dirty: 2,
      runs: [run(workbench, 4, 'main', 'pass', 5)],
      prs: [],
      issues: [issue(workbench, 5, 'Label the drawer fronts', ['model:balanced'], 60, { inWork: true, notes: ['branch issue/5-labels'] })],
    }),
  ];
}

/** Sample mode never runs gh. */
export const sampleActions: Actions = {
  merge: async () => ({ merged: false, message: 'Sample data: nothing merged' }),
  search: async (repo, query) => {
    const words = query.toLowerCase().split(/\s+/);
    return (repo.issues ?? []).filter(issue => words.every(word => issue.title.toLowerCase().includes(word)));
  },
};
