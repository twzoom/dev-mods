import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { conflictContext, type ConflictAction, type Launch } from './Start';
import type { Merge } from './Merge';
import type { ReviewActions } from './Review';
import { useWork, type TalkActions, type Work } from './useWork';
import type { Route } from './routes';
import type { InboxItem, Pr, Repo, Session, State } from './state';

const items: InboxItem[] = [
  { id: 'a', kind: 'agent-waiting', repo: 'atlas', number: 12, title: 'Claude is waiting', since: 1000, action: { type: 'agents' } },
  { id: 'b', kind: 'pr-ready', repo: 'garden', number: 8, title: 'Add watering', since: 1000,
    action: { type: 'merge', folder: 'garden', number: 8, head: 'x' } },
  { id: 'c', kind: 'ci-failing', repo: 'atlas', title: 'Tests failed on main', since: 1000,
    action: { type: 'link', url: 'https://example.test/run/1' } },
  { id: 'd', kind: 'later-kind' as InboxItem['kind'], place: 'notes', title: 'Update failed', since: 1000,
    action: { type: 'link', url: 'https://example.test/log' } },
];
const repo = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' };
const state: State = { sample: true, repos: [repo], updated: 1000, error: '', homeView: 'list', inbox: items };
const render = (next: State, route: Route) =>
  renderToStaticMarkup(<Dashboard state={next} route={route} error="" now={121000} hash="#secret" />).replaceAll('<!-- -->', '');

it('a failed update links to Update', () => {
  const failed: InboxItem = { id: 'u', kind: 'update-failed', place: 'Update', title: 'Codex CLI update failed: offline',
    since: 1000, action: { type: 'tools' } };
  const page = render({ ...state, inbox: [failed] }, 'list');
  expect(page).toContain('<span class="status failing">Update failed</span>');
  expect(page).toContain('href="/tools#secret">Open Update');
});

it('a stopped Merge ready run opens its repo', () => {
  const stopped: InboxItem = { id: 's', kind: 'merge-stopped', repo: 'atlas', number: 4, title: 'Merge ready stopped: checks failing',
    since: 1000, action: { type: 'repo', folder: 'atlas' } };
  const page = render({ ...state, inbox: [stopped] }, 'list');
  expect(page).toContain('<span class="status failing">Merge stopped</span>');
  expect(page).toContain('href="/repos/atlas#secret">Open repo');
});

it('gives every item a row with its status and action, unknown kinds included', () => {
  const sessions: Session[] = [{ host: 'claude', id: 'a', state: 'waiting', group: 'needs-input', last: 'waiting', at: 0, repo: 'atlas', issue: 12,
    limited: false, notification: 'permission_prompt', actions: ['terminal'] }];
  const waiting = { ...items[0], id: 'agent-waiting:claude:a' };
  const next = { ...state, repos: [repo, { ...repo, folder: 'garden', prs: [pr] }], sessions, inbox: [waiting, ...items.slice(1)] };
  const page = render(next, 'list');
  for (const [status, color] of [['Waiting for permission', 'asking'], ['Ready to merge', 'passing'], ['CI failing', 'failing'], ['later-kind', 'muted']]) {
    expect(page).toContain(`<span class="status ${color}">${status}</span>`);
  }
  for (const text of ['>Open terminal</button>', '>Merge</button>', 'https://example.test/run/1', 'https://example.test/log', 'Needs you · 4', '2m ago']) {
    expect(page).toContain(text);
  }
  expect(page).toContain('<span>Home</span><em class="count badge" title="Needs you">4</em>');
});

it('Needs you names every row that waits for the owner, and is left out on the solar view', () => {
  const home = render(state, 'home');
  const strip = /<nav class="needs-you".*?<\/nav>/.exec(home)?.[0];
  expect(strip).toContain('Needs you · 4');
  for (const text of ['atlas #12 <span class="asking">', 'garden #8 <span class="passing">Ready to merge', 'atlas <span class="failing">CI failing', 'notes <span class="muted">later-kind']) expect(strip).toContain(text);
  // What belongs to no repo here has a row too.
  expect(home.slice(home.indexOf('aria-label="Elsewhere"'))).toMatch(/later-kind.*notes/);
  expect(render({ ...state, homeView: 'solar' }, 'home')).not.toContain('needs-you');
  const empty = render({ ...state, inbox: [] }, 'home');
  expect(empty).not.toContain('needs-you');
  expect(empty).toContain('Nothing needs you right now.');
  expect(empty).not.toContain('count badge');
});

const pr: Pr = { number: 8, title: 'Add watering', branch: 'x', url: 'https://example.test/pull/8', head: 'x', author: '',
  review: '', checks: 'pass', isDraft: false, conflicts: false, behind: false, mergeState: 'CLEAN', closes: [],
  labels: ['merge:manual'], updatedAt: '1970-01-01T00:00:01Z', merge: { state: 'ready', reasons: [] } };

/** Clicks Merge while rendering, so no DOM is needed, and returns what the list would then show. */
function click(merge: Merge, prs: Pr[]) {
  let clicked = false;
  let shown: Work | undefined;
  function Harness() {
    shown = useWork([{ ...repo, folder: 'garden', prs }], [], { merge, resolveBatch: vi.fn(), dismiss: vi.fn(), clear: vi.fn(), start: vi.fn(), act: vi.fn(), talk: {} as TalkActions, reviews: {} as ReviewActions });
    if (!clicked) {
      clicked = true;
      shown.ask({ folder: 'garden', number: 8, head: 'x' });
    }
    return shown.dialog ?? null;
  }
  const page = renderToStaticMarkup(<Harness />);
  return { page, shown: shown! };
}

it('writes ask first', () => {
  const merge = vi.fn<Merge>(async () => ({ merged: true, message: 'Merged' }));
  const { page, shown } = click(merge, [pr]);
  expect(page).toContain('role="alertdialog"');
  expect(merge).not.toHaveBeenCalled();
  shown.dialog!.props.onAnswer(false);
  expect(merge).not.toHaveBeenCalled();
  shown.dialog!.props.onAnswer(true);
  expect(merge).toHaveBeenCalledExactlyOnceWith('garden', 8, 'x', undefined);
});

it('says so when the PR is gone', () => {
  expect(click(vi.fn<Merge>(), []).shown.failure).toBe('#8 is no longer open');
});

it('an agent without replies still offers mockup review in the dashboard', () => {
  const session: Session = { host: 'claude', id: 'r', state: 'finished', group: 'needs-input', phase: 'idle', resume: true, last: 'finished', at: 0,
    repo: 'atlas', issue: 1, limited: false, actions: ['terminal'] };
  const sessions: Session[] = [session, { ...session, id: 'm', issue: 2, phase: 'mockups', resume: false, mockupsUrl: 'https://example.test/m' }];
  const page = render({ ...state, sessions, inbox: [
    { id: 'agent-resume:claude:r', kind: 'agent-resume', title: 'Claude needs you to resume it', since: 0, repo: 'atlas', number: 1, action: { type: 'agents' } },
    { id: 'mockups:https://example.test/m', kind: 'mockups', title: 'Mockups to approve', since: 0, repo: 'atlas', number: 2, action: { type: 'link', url: 'https://example.test/m' } },
  ] }, 'list');
  expect(page).toContain('Waiting to resume</span>');
  expect(page).toContain('<button type="button" class="primary small">Open terminal</button>');
  expect(page).toContain('<button type="button" class="primary small">Review mockups</button>');
  expect(page).not.toContain('Open mockups');
});

it('offers one review before the mockup link arrives, even with another agent on the issue', () => {
  const agent: Session = { host: 'codex', id: 'm', state: 'finished', group: 'needs-input', phase: 'mockups', last: 'finished',
    at: 5, repo: 'atlas', issue: 2, limited: true };
  const sessions = [agent, { ...agent, id: 'other', limited: false, terminal: true }];
  const page = render({ ...state, sessions, inbox: [] }, 'list');
  expect(page.match(/>Review mockups<\/button>/g)).toHaveLength(1);
});

it('confirms conflict resume and keeps its context for model selection', () => {
  const action: ConflictAction = { type: 'conflict', folder: 'atlas', issues: [2, 3],
    conflict: { branches: ['issue/2-map', 'issue/3-navigation'], files: ['src/map.py'], since: 1 } };
  const next = { ...state, inbox: [{ ...items[0], kind: 'conflict' as const, action }] };
  for (const route of ['list', 'home'] as const) {
    const page = render(next, route);
    for (const label of ['>Conflict</span>', 'Fix conflict #2', 'Fix conflict #3']) expect(page).toContain(label);
  }
  const start = vi.fn<Launch>(async () => ({ message: 'started' }));
  let clicked = false;
  let shown: Work | undefined;
  function Harness() {
    shown = useWork([repo], ['codex'], { resolveBatch: vi.fn(), dismiss: vi.fn(), clear: vi.fn(), merge: vi.fn(), start, act: vi.fn(), talk: {} as TalkActions, reviews: {} as ReviewActions });
    if (!clicked) { clicked = true; shown.fix(action, 3); }
    return shown.dialog ?? null;
  }
  const question = renderToStaticMarkup(<Harness />);
  expect(question).toContain('Resume #3 in atlas with Codex? This uses tokens.');
  shown!.dialog!.props.onAnswer(false);
  expect(start).not.toHaveBeenCalled();
  shown!.dialog!.props.onAnswer(true);
  const context = 'Resolve the merge conflict between "issue/2-map" and "issue/3-navigation" in "src/map.py"';
  const request = { folder: 'atlas', number: 3, action: 'resume', host: 'codex', context };
  expect(start).toHaveBeenCalledExactlyOnceWith(request);
  action.conflict.files = ['a\nb\u2028c' + '"'.repeat(400)];
  expect(conflictContext(action)).toMatch(/^[^\p{Cc}\u2028\u2029]{1,300}$/u);
});

it('offers inspection for a real conflict without an open issue', () => {
  const action: ConflictAction = { type: 'conflict', folder: 'atlas', issues: [],
    conflict: { branches: ['main', 'other'], files: ['map'], since: 1, tips: ['abc', 'def'], published: true } };
  const page = () => render({ ...state, inbox: [{ ...items[0], kind: 'conflict', action }] }, 'home');
  expect(page()).toContain('atlas/compare/abc...def');
  expect(page()).toContain('No open issue');
  action.conflict.published = false;
  expect(page()).toContain('git diff abc def --');
  expect(page()).not.toContain('Fix conflict');
});

it('a conflict can be fixed from its repo too', () => {
  const conflict = { branches: ['issue/2-map', 'issue/3-navigation'] as [string, string], files: ['src/map.py'], since: 1 };
  const flights = { branches: conflict.branches.map(name => ({ name, files: ['src/map.py'] })), shared: [], conflicts: [conflict] };
  const inbox: InboxItem[] = [{ ...items[0], kind: 'conflict', action: { type: 'conflict', folder: 'atlas', issues: [2], conflict } }];
  const page = (next: InboxItem[]) => renderToStaticMarkup(<Dashboard state={{ ...state, repos: [{ ...repo, flights }], inbox: next }} route="repo" folder="atlas"
    error="" now={1000} />);
  expect(page(inbox)).toContain('>Fix conflict</button>');
  expect(page([])).not.toContain('Fix conflict');
});

it('a CI fix under way does not ask for the owner', () => {
  const fixing: InboxItem = { id: 'f', kind: 'ci-failing', repo: 'atlas', number: 8, title: 'Tests failed · Claude is fixing it',
    since: 1000, fixing: true, action: { type: 'agents' } };
  const repos: Repo[] = [{ ...repo, prs: [pr] }];
  expect(render({ ...state, repos, inbox: [fixing] }, 'list')).toContain('Nothing needs you right now.');
  const home = render({ ...state, repos, inbox: [fixing] }, 'home');
  for (const text of ['agents work on 1', 'CI failing', 'Tests failed · Claude is fixing it']) expect(home).toContain(text);
});

it('a conflict that its agent resolves does not ask for the owner or look like a failure', () => {
  const blocked: Pr = { ...pr, conflicts: true, base: 'main', merge: { state: 'blocked', reasons: ['conflicts'] } };
  const fixing: InboxItem = { id: 'f', kind: 'conflict', repo: 'atlas', number: 8, title: 'Conflicts with main · PR #5 merges first', since: 1000,
    fixing: true, action: { type: 'agents' } };
  const repos: Repo[] = [{ ...repo, prs: [blocked], conflictFixes: [{ pr: 8, head: 'x', stage: 'queued', ahead: 5, attempts: 0, limit: 5 }] }];
  expect(render({ ...state, repos, inbox: [fixing] }, 'list')).toContain('Nothing needs you right now.');
  const home = render({ ...state, repos, inbox: [fixing] }, 'home');
  for (const text of ['agents work on 1', 'Conflict waiting', 'PR #5 merges first', '● waiting: conflicts']) expect(home).toContain(text);
  expect(home).not.toContain('✗ blocked');
});

it('a failing PR without a run link offers the PR', () => {
  const owner: InboxItem = { id: 'o', kind: 'ci-failing', repo: 'atlas', number: 3, title: 'Tests failed on #3', since: 1000,
    action: { type: 'link', url: 'https://github.com/example/atlas/pull/3' } };
  expect(render({ ...state, inbox: [owner] }, 'list')).toContain('Open PR');
});

it('a cache warning says when, and offers the terminal first and Stop in the menu', () => {
  const session: Session = { host: 'claude', id: 'c', state: 'finished', group: 'review', last: 'finished', at: 0, idleSince: 0,
    repo: 'atlas', issue: 1, limited: false, actions: ['terminal', 'stop'] };
  const page = render({ ...state, sessions: [session], inbox: [{ id: 'agent-cache:claude:c:0', kind: 'agent-cache', since: 0,
    repo: 'atlas', number: 1, title: "Claude's cache expires at 14:32", action: { type: 'agents' } }] }, 'list');
  for (const text of ['Cache running out</span>', 'cache expires at 14:32',
    '<button type="button" class="primary small">Open terminal</button>', 'Stop…</button>']) expect(page).toContain(text);
});

it('a cache warning can be dismissed, also for an agent that only has a transcript', () => {
  const session: Session = { host: 'claude', id: 'c', state: 'finished', group: 'review', last: 'finished', at: 0, idleSince: 0,
    repo: 'atlas', limited: false, actions: ['transcript'] };
  const warned = { ...state, sessions: [session], inbox: [{ id: 'agent-cache:claude:c:0', kind: 'agent-cache' as const, since: 0,
    repo: 'atlas', title: "Claude's cache has expired", action: { type: 'agents' as const } }] };
  expect(render(warned, 'list')).toContain('>Dismiss warning</button>');
  expect(render({ ...warned, inbox: [] }, 'list')).not.toContain('Dismiss warning');
});
