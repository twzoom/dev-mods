import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { useMergeReady, type ReadyActions } from './Branches';
import { RepoDetail, type RepoActions } from './RepoDetail';
import type { Repo } from './state';

const pr = (number: number, more = {}) => ({ number, title: `Change ${number}`, branch: `issue/${number}-x`, base: 'main',
  url: `https://example.test/pull/${number}`, head: `head-${number}`, author: 'me', review: '', checks: 'pass' as const, isDraft: false,
  conflicts: false, behind: false, mergeState: 'CLEAN', closes: [], labels: ['merge:manual'],
  merge: { state: 'ready' as const, reasons: [] }, ...more });
const repo: Repo = { folder: 'garden', host: 'github.com', owner: 'example', name: 'garden', branch: 'main', defaultBranch: 'main', viewer: 'me',
  fetchedAt: 1000, prs: [pr(9), pr(4), pr(5, { labels: ['merge:auto'] }), pr(6, { base: 'issue/4-x' }), pr(7, { fork: true }), pr(10, { author: 'dependabot' }),
    pr(8, { merge: { state: 'waiting', reasons: ['checks running'] } })] };
const render = (more: Partial<Repo> = {}) => renderToStaticMarkup(<RepoDetail repo={{ ...repo, ...more }} actions={{} as RepoActions}
  status={{ now: 121000, error: '' }} />).replaceAll('<!-- -->', '');

it('shows the chosen tool’s usage and warns at the machine threshold on repo rows', () => {
  const issue = { number: 12, title: 'Seeds', url: '', labels: [], assignees: [], milestone: '', createdAt: '', status: '', inWork: false, notes: [] };
  const page = (host: 'claude' | 'codex', remaining?: number) => renderToStaticMarkup(<RepoDetail repo={{ ...repo, issues: [issue] }}
    actions={{} as RepoActions} status={{ now: 121000, error: '' }} hosts={[host]} usage={{
      tokens: [], startLimits: { weeklyStartBelow: 70, fiveHourStartBelow: 80 },
      limits: [{ id: 'codex', name: 'Codex', state: 'ok', windows: remaining === undefined ? [] :
        [{ id: 'w', label: 'Weekly', minutes: 10080, remaining, readAt: 0 }] }],
    }} />);
  expect(page('codex', 31)).toContain('Codex Weekly 69% used');
  expect(page('codex', 29)).toContain('Codex Weekly 71% used (above 70%)');
  expect(page('claude', 29)).not.toContain('above 70%');
  expect(page('codex')).not.toContain('% used');
});

/** Runs the step while rendering, so no DOM is needed, and returns what the hook then shows. */
function use(step: (ready: ReturnType<typeof useMergeReady>) => void, actions: Partial<ReadyActions> = {}) {
  let done = false;
  function Harness() {
    const ready = useMergeReady(repo, actions as ReadyActions, () => {}, () => {});
    if (!done) { done = true; step(ready); }
    return ready.dialog || null;
  }
  return renderToStaticMarkup(<Harness />);
}

it('explains the old tip and links to the merged PR even with no active branches', () => {
  const landed = { name: 'old', base: 'main', head: 'abc', pr: 42, local: false,
    conflicts: [{ branches: ['main', 'old'] as [string, string], files: ['map.ts'], since: 0 }] };
  const page = render({ flights: { branches: [], shared: [], conflicts: [], landed: [landed] } });
  for (const part of ['Already merged', 'garden/pull/42', 'old merged into main', 'map.ts', 'Review branches']) expect(page).toContain(part);
  expect(page).not.toContain('Fix conflict');
});

it('Merge ready counts the ready manual pull requests, asks first and lists the order', async () => {
  expect(render()).toContain('>Merge ready · 2</button>');
  expect(render({ viewer: undefined })).not.toContain('Merge ready');
  expect(render({ prs: [pr(5, { labels: ['merge:auto'] })] })).not.toContain('Merge ready');
  const mergeReady = vi.fn(async () => 'started');
  const dialog = use(ready => ready.ask(), { mergeReady });
  expect(dialog).toContain('Squash merge these, one at a time in this order: #4 &quot;Change 4&quot;, #9 &quot;Change 9&quot;?');
  expect(dialog).toContain('>Merge 2 PRs</button>');
  expect(mergeReady).not.toHaveBeenCalled();
});

it('every pull request row has a Merge button, disabled with reasons when not ready', () => {
  const page = render({ prs: [pr(4), pr(5, { labels: ['merge:auto'] }), pr(6, { merge: { state: 'blocked', reasons: ['conflicts'] } }), pr(8, { merge: { state: 'waiting', reasons: ['checks running'] } })] });
  expect(page.match(/>Merge<\/button>/g)).toHaveLength(4);
  expect(page.match(/<button type="button" class="small">Merge<\/button>/g)).toHaveLength(2);
  expect(page).toContain('title="Can&#x27;t merge yet: conflicts"');
  expect(page).toContain('title="Can&#x27;t merge yet: checks running"');
});

it('a run shows its step and can be stopped', () => {
  const page = render({ mergeRun: { queue: [4, 9], step: 'waiting for its checks' } });
  expect(page).toContain('Merge ready · #4 waiting for its checks · then #9');
  expect(page).toContain('>Stop</button>');
  expect(page).not.toContain('Merge ready · 2');
  expect(render({ mergeRun: { queue: [4], step: 'merging', stopping: true } })).toMatch(/disabled="">Stopping…</);
});

it('shows held branches, the other machine to pull on and the activity', () => {
  expect(render()).not.toMatch(/Branch updates|Activity/);
  const line = { v: 1 as const, at: 1000, branch: 'issue/4-x', pr: 4 };
  const page = render({
    keeping: { updating: 'issue/9-x', held: [{ branch: 'issue/4-x', pr: 4, reason: 'uncommitted changes in .claude/worktrees/4' }],
      pull: [{ branch: 'issue/5-x', pr: 5 }] },
    activity: [{ ...line, kind: 'update', via: 'worktree', commit: 'abcdef0123' }, { ...line, kind: 'merge', via: 'merge-ready', at: 900 },
      { ...line, kind: 'stopped', via: 'merge-ready', at: 800, error: 'checks failing' },
      { ...line, kind: 'held', via: 'update', at: 700, error: 'its agent is working' }],
  });
  for (const text of ['Branch updates · 3', 'not updated: uncommitted changes in .claude/worktrees/4', 'updated on GitHub; pull on the other machine',
    'Updated issue/4-x (#4) with main', 'href="https://github.com/example/garden/commit/abcdef0123"', '>abcdef0</a>', '2m ago',
    'Merged #4 with Merge ready', 'Merge ready stopped at #4: checks failing',
    'Did not update issue/4-x (#4) with main: its agent is working']) expect(page).toContain(text);
});
