import type { Repo } from './repos.ts';

export const sampleRepos: Repo[] = [
  { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' },
  { folder: 'garden', host: 'github.com', owner: 'example', name: 'garden' },
  { folder: 'workbench', host: 'github.com', owner: 'example', name: 'workbench' },
];

export const sampleBudgets = { 'github.com': { core: { remaining: 4250, limit: 5000, reset: 0 } } };
