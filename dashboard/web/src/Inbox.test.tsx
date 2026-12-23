import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { conflictContext, type ConflictAction, type Launch } from './Start';
import { InboxList, useInboxMerge, type Merge } from './Inbox';
import type { Route } from './routes';
import type { InboxItem, State } from './state';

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
  renderToStaticMarkup(<Dashboard state={next} route={route} error="" now={121000} hash="#secret" />);
const rows = (page: string) => /<ul class="rows inbox">.*?<\/ul>/.exec(page)?.[0];

it('a failed update links to Tools', () => {
  const failed: InboxItem = { id: 'u', kind: 'update-failed', place: 'Tools', title: 'Codex CLI update failed: offline',
    since: 1000, action: { type: 'tools' } };
  const page = render({ ...state, inbox: [failed] }, 'inbox');
  expect(page).toContain('<span class="chip failing">FAILED</span>');
  expect(page).toContain('href="/tools#secret">Open Tools');
});

it('a stopped Merge ready run opens its repo', () => {
  const stopped: InboxItem = { id: 's', kind: 'merge-stopped', repo: 'atlas', number: 4, title: 'Merge ready stopped: checks failing',
    since: 1000, action: { type: 'repo', folder: 'atlas' } };
  const page = render({ ...state, inbox: [stopped] }, 'inbox');
  expect(page).toContain('<span class="chip failing">STOPPED</span>');
  expect(page).toContain('href="/repos/atlas#secret">Open repo');
});

it('lists every item with its label and action, unknown kinds included', () => {
  const page = render(state, 'inbox');
  for (const [label, color] of [['ASKING', 'asking'], ['READY', 'passing'], ['FAILING', 'failing'], ['LATER-KIND', 'muted']]) {
    expect(page).toContain(`<span class="chip ${color}">${label}</span>`);
  }
  for (const text of ['href="/agents#secret">Open agent', '>Merge</button>', 'https://example.test/run/1',
    'https://example.test/log', '4 items, newest first', 'Notifications: off', '2m ago']) expect(page).toContain(text);
  expect(page).toContain('<span>Inbox</span><em class="count badge">4</em>');
});

it('needs you matches the inbox and is left out when empty or on the solar view', () => {
  const home = render(state, 'home');
  expect(home).toContain('Needs you · 4');
  expect(rows(home)).toBe(rows(render(state, 'inbox')));
  expect(home.indexOf('Needs you')).toBeLessThan(home.indexOf('<table'));
  expect(render({ ...state, homeView: 'solar' }, 'home')).not.toContain('Needs you');
  const empty = { ...state, inbox: [] };
  expect(render(empty, 'home')).not.toContain('Needs you');
  expect(render(empty, 'inbox')).toContain('Nothing needs you right now.');
  expect(render(empty, 'inbox')).not.toContain('count badge');
});

const pr = { number: 8, title: 'Add watering', branch: 'x', url: 'https://example.test/pull/8', head: 'x', author: '',
  review: '', checks: 'pass' as const, isDraft: false, conflicts: false, behind: false, mergeState: 'CLEAN', closes: [],
  labels: ['merge:manual'], updatedAt: '1970-01-01T00:00:01Z', merge: { state: 'ready' as const, reasons: [] } };

/** Clicks Merge while rendering, so no DOM is needed, and returns what the list would then show. */
function click(merge: Merge, prs: typeof pr[]) {
  let clicked = false;
  let shown: ReturnType<typeof useInboxMerge> | undefined;
  function Harness() {
    shown = useInboxMerge([{ ...repo, folder: 'garden', prs }], merge, { hosts: [], start: vi.fn() }, vi.fn());
    if (!clicked) {
      clicked = true;
      shown.ask({ type: 'merge', folder: 'garden', number: 8, head: 'x' });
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
  expect(merge).toHaveBeenCalledExactlyOnceWith('garden', 8, 'x');
});

it('says so when the PR is gone', () => {
  expect(click(vi.fn<Merge>(), []).shown.failure).toBe('#8 is no longer open');
});

it('links resume and mockup items', () => {
  const page = renderToStaticMarkup(<InboxList now={1000} hash="" onGo={() => {}} merging={false} onMerge={() => {}} fix={() => {}} onSession={() => {}} items={[
    { id: 'r', kind: 'agent-resume', title: 'Claude needs you to resume it', since: 0, repo: 'atlas', action: { type: 'agents' } },
    { id: 'm', kind: 'mockups', title: 'Mockups to approve', since: 0, repo: 'atlas', action: { type: 'link', url: 'https://example.test/m' } },
  ]} />);
  expect(page).toContain('>RESUME</span>');
  expect(page).toContain('>Resume agent</a>');
  expect(page).toContain('href="https://example.test/m" target="_blank" rel="noreferrer">Open mockups</a>');
});

it('confirms conflict resume and keeps its context for model selection', () => {
  const action: ConflictAction = { type: 'conflict', folder: 'atlas', issues: [2, 3],
    conflict: { branches: ['issue/2-map', 'issue/3-navigation'], files: ['src/map.py'], since: 1 } };
  const next = { ...state, inbox: [{ ...items[0], kind: 'conflict' as const, action }] };
  for (const route of ['inbox', 'home'] as const) {
    const page = render(next, route);
    for (const label of ['CONFLICT', 'Fix conflict #2', 'Fix conflict #3']) expect(page).toContain(label);
  }
  const start = vi.fn<Launch>(async () => ({ message: 'started' }));
  let clicked = false;
  let shown: ReturnType<typeof useInboxMerge> | undefined;
  function Harness() {
    shown = useInboxMerge([repo], vi.fn(), { hosts: ['codex'], start }, vi.fn());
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

it('a CI fix under way shows FAILING and Open agent', () => {
  const fixing: InboxItem = { id: 'f', kind: 'ci-failing', repo: 'atlas', number: 3, title: 'Tests failed · Claude is fixing it',
    since: 1000, fixing: true, action: { type: 'agents' } };
  const page = render({ ...state, inbox: [fixing] }, 'inbox');
  expect(page).toContain('FAILING');
  expect(page).toContain('Open agent');
});

it('a failing PR without a run link offers the PR', () => {
  const owner: InboxItem = { id: 'o', kind: 'ci-failing', repo: 'atlas', number: 3, title: 'Tests failed on #3', since: 1000,
    action: { type: 'link', url: 'https://github.com/example/atlas/pull/3' } };
  expect(render({ ...state, inbox: [owner] }, 'inbox')).toContain('Open PR');
});

const cache: InboxItem = { id: 'k', kind: 'agent-cache', repo: 'atlas', number: 12, title: "Claude's cache has expired",
  since: 1000, action: { type: 'session', host: 'claude', id: 'one', actions: ['terminal', 'stop'] } };

it('a cache warning offers the session actions, or the Agents screen without any', () => {
  const page = render({ ...state, inbox: [cache] }, 'inbox');
  for (const text of ['>CACHE</span>', '>Open terminal</button>', '>Stop</button>']) expect(page).toContain(text);
  const bare = { ...cache, action: { type: 'session' as const, host: 'claude' as const, id: 'one', actions: [] } };
  expect(render({ ...state, inbox: [bare] }, 'inbox')).toContain('href="/agents#secret">Open agent');
});

it('opens a terminal at once and asks before it stops an agent', () => {
  const act = vi.fn(async () => 'Done');
  const run = (action: 'terminal' | 'stop') => {
    let clicked = false;
    let shown: ReturnType<typeof useInboxMerge> | undefined;
    function Harness() {
      shown = useInboxMerge([repo], vi.fn(), { hosts: [], start: vi.fn() }, act);
      if (!clicked) { clicked = true; shown.onSession(cache, action); }
      return shown.dialog ?? null;
    }
    return { page: renderToStaticMarkup(<Harness />), shown: shown! };
  };
  expect(run('terminal').page).toBe('');
  expect(act).toHaveBeenCalledExactlyOnceWith(cache.action, 'terminal');
  act.mockClear();
  const { page, shown } = run('stop');
  expect(page).toContain('Stop Claude on atlas #12? This interrupts its work.');
  expect(act).not.toHaveBeenCalled();
  shown.dialog!.props.onAnswer(true);
  expect(act).toHaveBeenCalledExactlyOnceWith(cache.action, 'stop');
});
