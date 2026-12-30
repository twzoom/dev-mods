import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MergeButton, untestedQuestion, useMerge, type Merge } from './Merge';
import type { Repo } from './state';

const pr = (merge: { state: 'ready' | 'waiting' | 'blocked'; reasons: string[] }) => ({ number: 4, title: 'Change', branch: 'issue/4-x',
  base: 'main', url: 'https://example.test/pull/4', head: 'abc', author: 'me', review: '', checks: 'pass' as const, isDraft: false,
  conflicts: false, behind: false, mergeState: 'CLEAN', closes: [], labels: ['merge:auto'], merge });
const button = (merge: Parameters<typeof pr>[0], busy = false) =>
  renderToStaticMarkup(<MergeButton pr={pr(merge)} busy={busy} onMerge={() => {}} />);

it('shows Merge enabled only when ready, else disabled with the reasons', () => {
  expect(button({ state: 'ready', reasons: [] })).toBe('<button type="button" class="small">Merge</button>');
  expect(button({ state: 'ready', reasons: [] }, true)).toContain('disabled=""');
  const blocked = button({ state: 'blocked', reasons: ['draft', 'conflicts'] });
  expect(blocked).toContain('disabled=""');
  expect(blocked).toContain('title="Can&#x27;t merge yet: draft, conflicts"');
  expect(button({ state: 'waiting', reasons: ['checks running'] })).toContain('Can&#x27;t merge yet: checks running');
});

it('asks first before it merges, and refuses a pull request that is gone', () => {
  const repos = [{ folder: 'garden', prs: [pr({ state: 'ready', reasons: [] })] } as unknown as Repo];
  const merge = vi.fn<Merge>();
  const failures: string[] = [];
  let asked = false;
  function Harness({ number }: { number: number }) {
    const merger = useMerge(repos, merge, () => {}, text => failures.push(text));
    if (!asked) { asked = true; merger.ask({ folder: 'garden', number }); }
    return merger.dialog || null;
  }
  renderToStaticMarkup(<Harness number={9} />);
  expect(failures).toEqual(['#9 is no longer open']);
  expect(merge).not.toHaveBeenCalled();
});

it('shows the question for a ready pull request and merges nothing until it is answered', () => {
  const repos = [{ folder: 'garden', prs: [pr({ state: 'ready', reasons: [] })] } as unknown as Repo];
  const merge = vi.fn<Merge>();
  let asked = false;
  function Harness() {
    const merger = useMerge(repos, merge, () => {}, () => {});
    if (!asked) { asked = true; merger.ask({ folder: 'garden', number: 4 }); }
    return merger.dialog || null;
  }
  expect(renderToStaticMarkup(<Harness />)).toContain('Change');
  expect(merge).not.toHaveBeenCalled();
});

it('asks about an untested merge with the reason and the branch it was not tested with', () => {
  expect(untestedQuestion('The branch of #4 was not updated: its agent is working', 4, 'main')).toBe(
    'The branch of #4 was not updated: its agent is working. Merge #4 as it is? This commit was not tested with the newest main.');
  expect(untestedQuestion('#4 was not updated.', 4, 'trunk')).toContain('updated. Merge #4');
});
