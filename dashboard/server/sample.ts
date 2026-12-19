import type { Session } from '../types.ts';
import type { Repo } from './repos.ts';

export const sampleRepos: Repo[] = [
  { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' },
  { folder: 'garden', host: 'github.com', owner: 'example', name: 'garden' },
  { folder: 'workbench', host: 'github.com', owner: 'example', name: 'workbench' },
];

export const sampleBudgets = { 'github.com': { core: { remaining: 4250, limit: 5000, reset: 0 } } };

export function sampleSessions(now = Date.now()): Session[] {
  const ago = (minutes: number) => now - minutes * 60000;
  return [
    { host: 'claude', id: 'sample-1', state: 'waiting', group: 'needs-input', last: 'waiting', at: ago(2),
      notification: 'permission_prompt', repo: 'atlas', issue: 12, worktree: '12', branch: 'issue/12-map-export', limited: false },
    { host: 'claude', id: 'sample-2', state: 'finished', group: 'review', last: 'finished', at: ago(9),
      repo: 'garden', branch: 'main', limited: false },
    { host: 'codex', id: 'sample-3', state: 'finished', group: 'review', last: 'finished', at: ago(24),
      repo: 'workbench', issue: 7, worktree: '7', branch: 'issue/7-faster-search', limited: true },
    { host: 'claude', id: 'sample-4', state: 'working', group: 'working', last: 'working', at: ago(1),
      repo: 'atlas', issue: 15, worktree: '15', branch: 'issue/15-tile-cache', limited: false },
    { host: 'claude', id: 'sample-5', state: 'ended', group: 'completed', last: 'ended', at: ago(190),
      folder: 'notes', limited: false },
  ];
}
