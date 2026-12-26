import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { nextUp } from './next';
import type { Repo, Session, State, WorkIssue } from './state';

const issue = (number: number, more: Partial<WorkIssue> = {}): WorkIssue => ({ number, title: `Issue ${number}`, url: `https://example.test/issues/${number}`,
  labels: [], assignees: [], milestone: '', createdAt: '', updatedAt: '', status: '', inWork: false, notes: [], ...more });
const base = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas', viewer: 'me', fetchedAt: 1000 };
const repo = (...issues: WorkIssue[]): Repo => ({ ...base, issues, prs: [] });
const link = (number: number, other?: string) => ({ number, why: 'link' as const, ...other && { repo: other } });
const pick = (...issues: WorkIssue[]) => nextUp(repo(...issues))?.issue?.number;

it('suggests the issue that disturbs least and frees most', () => {
  expect(pick(issue(3), issue(2))).toBe(2);
  expect(pick(issue(2), issue(3, { labels: ['Bug'] }))).toBe(3);
  expect(pick(issue(2, { labels: ['bug'] }), issue(3), issue(4, { blockers: [link(3)] }))).toBe(3);
  const overlaps = [{ path: 'map.py', branches: ['issue/9-x'] }];
  expect(pick(issue(2), issue(3, { overlaps }), issue(4, { blockers: [link(3)] }))).toBe(2);
  // An issue of the same number elsewhere is another one.
  expect(pick(issue(2), issue(3), issue(4, { blockers: [link(3, 'example/other')] }))).toBe(2);
  expect(nextUp(repo(issue(3), issue(4, { blockers: [link(3)] }), issue(5, { blockers: [link(3)] })))?.why).toBe('Nothing blocks it · 2 issues wait for it');
  expect(nextUp(repo(issue(3, { overlaps })))?.why).toBe('Nothing blocks it · it names files that another branch changes');
});

it('leaves out what is not ready and says why', () => {
  const why = (more: Partial<WorkIssue>, extra: Partial<Repo> = {}, sessions: Session[] = []) => {
    const next = nextUp({ ...repo(issue(3, more)), ...extra }, sessions);
    expect(next?.issue).toBeUndefined();
    return next?.why.replace('Nothing ready: #3 ', '');
  };
  expect(why({ inWork: true })).toBe('is in work');
  expect(why({}, { prs: [{ closes: ['https://example.test/issues/3'], branch: 'x' }] as never })).toBe('is in work');
  expect(why({}, {}, [{ host: 'claude', id: 'a', repo: 'atlas', issue: 3, state: 'finished', group: 'review' } as Session])).toBe('is in work');
  expect(why({ blockers: [link(2), link(4, 'example/other')] })).toBe('waits for #2 and example/other#4');
  expect(why({ unsure: true })).toBe('may wait for something that could not be read');
  expect(why({ labels: ['Question'] })).toBe('is labeled question');
  expect(why({ assignees: ['someone'] })).toBe('is assigned to someone else');
  expect(why({ assignees: ['me'] }, { viewer: undefined })).toBe('is assigned, and your GitHub account could not be read');
  const batch = { id: 'b', issues: [{ number: 3 }] } as never as NonNullable<Repo['batch']>;
  expect(why({}, { batch })).toBe('is in the batch');
  for (const ended of [{ stopped: 5 }, { finished: 5 }]) expect(nextUp({ ...repo(issue(3)), batch: { ...batch, ...ended } })?.issue?.number).toBe(3);
  expect(pick(issue(3, { assignees: ['someone', 'Me'] }))).toBe(3);
  expect(nextUp(repo())).toEqual({ why: 'No open issues' });
  expect(nextUp(base)).toBeUndefined();
  expect(nextUp(repo(...[5, 4, 3, 2, 1].map(number => issue(number, { inWork: true }))))?.why)
    .toBe('Nothing ready: #1 is in work, #2 is in work, #3 is in work and 2 more');
});

it('stands on the card of Home, on the repo screen and in the planet panel', () => {
  const full: Repo = { ...repo(issue(6, { title: 'Cut the panel' }), issue(7, { blockers: [link(6)] })), finished: [
    { number: 5, title: 'Label the drawers', url: 'https://example.test/issues/5', at: 60_000 },
    { number: 4, title: 'Tidy up', url: 'https://example.test/pull/4', at: 60_000, pr: true }] };
  const render = (route: 'list' | 'repo' | 'home', shown: Repo, more: object = {}) => renderToStaticMarkup(<Dashboard state={{ sample: true, repos: [shown],
    updated: 1000, error: '', homeView: 'solar' } satisfies State} route={route} folder="atlas" error="" now={120_000} {...more} />).replaceAll('<!-- -->', '');
  const card = render('list', full);
  expect(card).toMatch(/<span class="status passing">Next up<\/span>.*Cut the panel<\/a>.*Nothing blocks it · 1 issue waits for it.*>Start<\/button>/);
  for (const text of ['1 more issue not started', 'Last finished: #5 Label the drawers <span class="muted">1m ago']) expect(card).toContain(text);
  expect(card).not.toContain('Tidy up');
  // The others unfold, each with what holds it up.
  const open = render('list', full, { row: 'atlas#7' });
  expect(open).toMatch(/aria-label="Issues not started in atlas".*Waits for #6/);
  const panel = render('home', full, { solar: { planet: 'atlas' } });
  for (const text of ['#5 Label the drawers</a>', '#6 Cut the panel</a>']) expect(panel).toContain(text);
  const detail = render('repo', full);
  const top = detail.slice(detail.indexOf('Just finished'), detail.indexOf('Pull requests'));
  for (const text of ['#5 Label the drawers', '#4 Tidy up', 'Next up', '#6 Cut the panel', 'Nothing blocks it', '>Start</button>']) expect(top).toContain(text);
  for (const text of ['Nothing finished yet', 'No open issues']) expect(render('repo', { ...repo(), finished: [] })).toContain(text);
  expect(render('list', { ...repo(), finished: [] })).toContain('No open issues');
  expect(render('list', repo(issue(3, { inWork: true })))).toContain('Nothing ready: #3 is in work');
  expect(render('list', { ...base, fetchedAt: undefined })).toContain('Waiting for GitHub…');
});
