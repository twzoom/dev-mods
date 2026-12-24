import { join } from 'node:path';
import { merge, presence, type Place } from '../server/sessions.ts';

/** A Claude agent in its issue's worktree whose turn is over, as the consumers of sessions get it. */
export function waitingAgent({ repo, path, issue, now }: { repo: Place['repo']; path: string; issue: number; now: number }, status: 'busy' | 'idle') {
  const cwd = join(path, '.claude', 'worktrees', String(issue));
  const hooks = [{ host: 'claude' as const, id: 'one', event: 'finished' as const, cwd, at: now - 60_000, turnAt: now - 600_000,
    snapshot: { at: now - 60_000, tasks: status === 'busy' ? [{ id: 'a1', type: 'subagent' }] : [], crons: 0 } }];
  const agents = { rows: [{ id: 'one', short: 'aaaaaaaa', status, cwd, startedAt: 0 }], readAt: now - 1000, since: new Map([['one', now - 600_000]]) };
  const rows = merge(hooks, agents, [{ repo, path, worktrees: [] }], now, [], [], undefined, new Map([['one', []]]));
  return { rows, presence: presence(rows, hooks, agents.rows, [], true) };
}
