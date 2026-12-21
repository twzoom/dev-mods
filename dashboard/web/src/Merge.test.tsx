import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MergeButton, useMerge, type Merge } from './Merge';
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

it('asks first, and refuses a pull request that is gone', () => {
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
