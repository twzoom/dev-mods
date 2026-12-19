import { expect, it } from 'vitest';
import type { Repo } from './state';
import { changes, lastActivity, mainCi, sortRepos } from './summary';

const run = (state: 'pass' | 'fail' | 'pending', createdAt: string, branch = 'main', workflow = 'Tests') =>
  ({ id: 1, workflow, title: '', branch, state, createdAt, url: '' });
const repo = (folder: string, more: Partial<Repo> = {}): Repo =>
  ({ folder, host: 'github.com', owner: 'example', name: folder, ...more });
const ready = { number: 1, labels: ['merge:manual'], merge: { state: 'ready', reasons: [] }, updatedAt: '2026-01-01T00:00:00Z' };

it('main CI, changes, activity and order', () => {
  const old = '2026-01-01T00:00:00Z';
  const recent = '2026-01-02T00:00:00Z';
  expect(mainCi(repo('a'))).toBeUndefined();
  expect(mainCi(repo('a', { runs: [run('fail', recent, 'other')] }))).toBeUndefined();
  expect(mainCi(repo('a', { runs: [run('fail', old), run('pass', recent)] }))).toBe('passing');
  expect(mainCi(repo('a', { runs: [run('pass', recent), run('pending', old, 'main', 'Lint')] }))).toBe('running');
  expect(mainCi(repo('a', { defaultBranch: 'trunk', runs: [run('fail', old, 'trunk')] }))).toBe('failing');
  expect(changes(repo('a', { dirty: 2, ahead: 1 }))).toBe(3);
  expect(lastActivity(repo('a'))).toBe('');
  expect(lastActivity(repo('a', { runs: [run('pass', recent)], prs: [ready] as never }))).toBe(recent);
  const rows = [
    repo('quiet'), repo('busy', { runs: [run('pass', recent)] }),
    repo('broken', { runs: [run('fail', old)] }), repo('waiting', { prs: [ready] as never }),
  ];
  expect(sortRepos(rows).map(row => row.folder)).toEqual(['broken', 'waiting', 'busy', 'quiet']);
});
