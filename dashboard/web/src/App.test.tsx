import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { buildCommands } from './commands';
import { Confirm } from './Confirm';
import { useStart, workWarning, type Launch } from './Start';
import { Palette } from './Palette';
import { savedView, storeView } from './phone';
import type { Route } from './routes';
import type { Session, State } from './state';

const repo = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' };
const state: State = { sample: true, repos: [repo], updated: 1000, error: '', homeView: 'list' };
const render = (next?: State, route: Route = 'home', error = '') =>
  renderToStaticMarkup(<Dashboard state={next} route={route} error={error} now={6000} />);

it('sidebar lists screens and only available counts', () => {
  const page = render(state);
  for (const label of ['Home', 'Repos', 'Usage', 'Tools']) expect(page).toContain(`<span>${label}</span>`);
  expect(page.match(/class="count[^"]*"/g)).toEqual(['class="count"']);
  expect(page).toContain('<span>Repos</span><em class="count">1</em>');
  expect(page).toContain('Search or run… <kbd>Ctrl K</kbd>');
  expect(page).toContain('Sample data');
});

it('shell states and status line', () => {
  expect(render()).toContain('Loading…');
  const failed = render(undefined, 'home', 'Could not load repositories');
  expect(failed).toContain('role="alert">Could not load repositories');
  expect(failed).toContain('Retrying…');
  expect(render({ ...state, repos: [] })).toContain('No repositories found');
  expect(render({ ...state, repos: [] }, 'repos')).toContain('No repositories found');
  for (const route of ['home', 'inbox', 'repos'] as const) expect(render(state, route)).toContain('updated 5 s ago');
  expect(render({ ...state, error: 'root is gone' }, 'usage')).toContain('role="alert">root is gone');
  expect(render(state, 'repos')).toContain('href="/repos/atlas"');
  const both = renderToStaticMarkup(<Dashboard state={{ ...state, error: 'root is gone' }} route="home" error=""
    actionError="Could not save the home view" now={6000} hash="#secret" />);
  expect(both).toContain('Could not save the home view · root is gone');
  expect(both).toContain('href="/repos#secret"');
  expect(render(state, 'tools')).toContain('<h1>Tools</h1>');
  expect(render(state, 'notFound')).toContain('Not found');
});

it('home header and both views', () => {
  const list = render(state);
  for (const text of ['<h1>Home</h1>', '1 repo · updated 5 s ago', 'List', 'Solar system', 'Notifications: off', 'Start batch']) {
    expect(list).toContain(text);
  }
  expect(list).toContain('class="tabs"');
  const solar = render({ ...state, homeView: 'solar' });
  expect(solar).toContain('class="scene"');
  expect(solar).toContain('aria-label="atlas no CI runs"');
  expect(solar).not.toContain('class="tabs"');
  // The other tabs are lists, whatever Home opens with.
  expect(render({ ...state, homeView: 'solar' }, 'agents')).toContain('class="tabs"');
});

it('has a bar, a menu and cards instead of tables at the width of a phone', () => {
  const at = (route: Route, more: Partial<State> = {}) => renderToStaticMarkup(<Dashboard state={{ ...state, ...more }} route={route} folder="atlas" error="" now={6000} hash="#secret" narrow />).replaceAll('<!-- -->', '');
  const home = at('home');
  for (const text of ['aria-label="Search or run"', 'aria-label="Filter"', 'Start batch', 'value="solar"', '>Cancel</button>']) expect(home).toContain(text);
  for (const text of ['Ctrl K', '<kbd>', 'Filter…', 'Notifications']) expect(home).not.toContain(text);
  expect(at('agents')).not.toContain('value="solar"');
  expect(at('repos')).not.toContain('<table');
  expect(at('repos', { repos: [full] })).toMatch(/<a class="repo-card" href="\/repos\/atlas#secret"><strong>atlas<\/strong>.*✗ failing.*2 PRs.*main: 3 changes/);
  const repo = at('repo', { repos: [full] });
  expect(repo).toContain('href="/repos#secret" aria-label="Back to Repos"');
  for (const text of ['Clean up…', 'Setup']) expect(repo.split(text)).toHaveLength(2);
  const tokens = [{ folder: 'atlas', issues: [{ issue: '12', claude: { input: 2_000_000, output: 3000 } }] }];
  const usage = at('usage', { usage: { limits: [], tokens, tokensAt: 1 } as unknown as State['usage'] });
  expect(usage).not.toContain('<table');
  expect(usage).toContain('2.0M in · 3k out');
});

it('a phone keeps its Home view in its own browser, and begins with the list', () => {
  const kept = new Map<string, string>();
  const post = vi.fn(async () => {});
  vi.stubGlobal('localStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } });
  try {
    expect(savedView()).toBe('list');
    expect(storeView(true, 'solar', post)).toBeUndefined();
    expect(savedView()).toBe('solar');
    expect(post).not.toHaveBeenCalled();
    // The computer posts its choice and keeps none in the browser.
    expect(storeView(false, 'list', post)).toBeInstanceOf(Promise);
    expect(post).toHaveBeenCalledExactlyOnceWith('list');
    expect(savedView()).toBe('solar');
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    storeView(true, 'solar', post);
    expect(savedView()).toBe('list');
  } finally { vi.unstubAllGlobals(); }
  // What this phone chose counts, whatever the computer shows.
  expect(renderToStaticMarkup(<Dashboard state={{ ...state, homeView: 'solar' }} view="list" phone route="home" error="" now={6000} />)).not.toContain('class="scene"');
});

it('view switch follows state', () => {
  const checked = (view: State['homeView']) =>
    /<input[^>]*checked=""[^>]*>/.exec(render({ ...state, homeView: view }))?.[0];
  expect(checked('list')).toContain('value="list"');
  expect(checked('solar')).toContain('value="solar"');
});

it('palette shows shortcuts', () => {
  const commands = buildCommands([repo], { go: () => {}, openRepo: () => {}, setView: () => {}, update: () => {}, batch: () => {}, session: () => {} });
  const page = renderToStaticMarkup(<Palette commands={commands} onClose={() => {}} />);
  expect(page).toContain('role="dialog" aria-modal="true"');
  for (const group of ['Screens', 'Repos', 'Actions']) expect(page).toContain(`role="group" aria-label="${group}"`);
  expect(page.match(/role="option"/g)).toHaveLength(commands.length);
  expect(page).toContain('<span>Switch to Solar system view</span><kbd>s</kbd>');
  expect(page).toContain('<span>Start batch</span>');
});

it('shows calls left for each GitHub host in Usage, and elsewhere only when few are left', () => {
  const budgets = {
    'github.com': { core: { remaining: 4000, limit: 5000, reset: 0 } },
    'example.test': { core: { remaining: 0, limit: 1000, reset: 0 } },
    'unknown.test': {},
  };
  const usage = render({ ...state, budgets }, 'usage');
  for (const text of ['GitHub calls left', 'github.com', 'core: 4,000 / 5,000', 'core: 0 / 1,000', 'unknown.test', '>unknown</span>']) expect(usage).toContain(text);
  const home = render({ ...state, budgets });
  expect(home).toContain('example.test · core: 0 / 1,000 calls left');
  expect(home).not.toContain('github.com ·');
});

it('shows a host rate limit until its deadline', () => {
  const html = render({ ...state, pauses: { 'github.com': 61000, 'expired.test': 5000 } });
  expect(html).toContain(`github.com · GitHub limit reached, resumes at ${new Date(61000).toLocaleTimeString()}`);
  expect(html).not.toContain('expired.test');
});

const at = '1970-01-01T00:00:01Z';
const pr = { number: 8, title: 'Add watering', branch: 'x', url: 'https://example.test/pull/8', author: '', review: '',
  checks: 'pass' as const, isDraft: false, conflicts: false, behind: false, mergeState: 'CLEAN', closes: [],
  labels: ['bug', 'merge:manual'], updatedAt: at, merge: { state: 'ready' as const, reasons: [] } };
const issue = { number: 7, title: 'Seed list', url: 'https://example.test/issues/7', labels: ['model:balanced'],
  assignees: [], milestone: 'Spring', createdAt: at, status: '', inWork: true, notes: ['PR #10'] };
const full = { ...repo, branch: 'main', defaultBranch: 'main', dirty: 2, ahead: 1, fetchedAt: 1000,
  runs: [{ id: 1, workflow: 'Tests', title: '', branch: 'main', state: 'fail' as const, createdAt: at, url: 'https://example.test/run/1' }],
  prs: [pr, { ...pr, number: 10, isDraft: true, url: 'https://example.test/pull/10', merge: { state: 'blocked' as const, reasons: ['draft'] } }],
  issues: [issue, { ...issue, number: 9, title: 'Picker', url: 'https://example.test/issues/9', inWork: false, notes: [] }] };

it('repos table columns and order', () => {
  const quiet = { ...repo, folder: 'alpha', fetchedAt: 1000 };
  const page = renderToStaticMarkup(<Dashboard state={{ ...state, repos: [quiet, full] }} route="repos" error="" now={6000} hash="#secret" />);
  for (const name of ['Repo', 'Main CI', 'Open PRs', 'Agents', 'Branches', 'Last activity']) expect(page).toContain(`>${name}</th>`);
  expect(page).toContain('class="table-scroll"');
  expect(page).toContain('href="/repos/atlas#secret"');
  expect(page).toContain('<span class="changes">main: 3 changes</span>');
  expect(page).toContain('<td class="failing">✗ failing</td>');
  expect(page).toContain('— no runs');
  expect(page.indexOf('>atlas</a>')).toBeLessThan(page.indexOf('>alpha</a>'));
  const agent = { host: 'claude' as const, state: 'working' as const, last: 'working', at: 0, repo: 'atlas', limited: false };
  const counted = render({ ...state, sessions: [{ ...agent, id: 'a', group: 'working' }, { ...agent, id: 'b', group: 'needs-input' },
    { ...agent, id: 'c', group: 'completed' }] }, 'repos').replaceAll('<!-- -->', '');
  expect(counted).toContain('<td>2<span class="asking"> · 1 asking</span></td>');
});

it('repo detail matches the pane', () => {
  const page = renderToStaticMarkup(<Dashboard state={{ ...state, repos: [{ ...full, stale: true }] }} route="repo"
    folder="atlas" error="" now={6000} />).replaceAll('<!-- -->', '');
  for (const heading of ['CI · 1', 'Pull requests · 2', 'In work · 1', 'Not started · 1']) expect(page).toContain(heading);
  expect(page).toContain('example/atlas · main ↑1 ~2 · GitHub data 5s ago');
  expect(page).toContain('GitHub refresh failed; showing the last data');
  // Every pull request has one; the blocked one is disabled and says why.
  expect(page.match(/>Merge<\/button>/g)).toHaveLength(2);
  expect(page).toContain('title="Can&#x27;t merge yet: draft"');
  expect(page).toContain('✓ ready to merge');
  expect(page).toContain('✗ blocked: draft');
  expect(page.indexOf('merge:manual')).toBeLessThan(page.indexOf('>bug<'));
  expect(page).toContain('title="Model tier">balanced</span>');
  // The work comes before the repository's own state.
  expect(page.indexOf('Not started · 1')).toBeLessThan(page.indexOf('CI · 1'));
  expect(page).toContain('⚑ Spring');
  expect(page).toContain('PR #10');
  for (const url of ['run/1', 'pull/8', 'pull/10', 'issues/7', 'issues/9']) expect(page).toContain(`href="https://example.test/${url}"`);
  expect(page.match(/Sort: Lowest number/g)).toHaveLength(3);
  expect(page).toContain('placeholder="Search all open issues"');
  const missing = renderToStaticMarkup(<Dashboard state={state} route="repo" folder="none" error="" now={6000} />);
  expect(missing.replaceAll('<!-- -->', '')).toContain('No repository named none');
});

it('confirmation shows the shared question', () => {
  const page = renderToStaticMarkup(<Confirm question="Squash merge #8?" answer="Merge" onAnswer={() => {}} />);
  expect(page).toContain('role="alertdialog"');
  expect(page).toContain('Squash merge #8?');
  expect(page).toMatch(/>Cancel<\/button>.*>Merge<\/button>/);
});

it('agents screen and its count of unfinished sessions', () => {
  const session = { host: 'claude' as const, state: 'working' as const, last: 'working', at: 1000, repo: 'atlas', limited: false };
  const sessions = [{ ...session, id: 'a', group: 'working' as const }, { ...session, id: 'b', group: 'completed' as const }];
  const page = render({ ...state, sessions }, 'agents');
  expect(page).toContain('>Agents<em class="count">1</em></a>');
  expect(page).toContain('aria-label="Agents working"');
  expect(render(state, 'agents')).toContain('No agent sessions yet');
});

it('opens the setup pane beside a repo', () => {
  const setup = { branch: 'main', revision: 'a1b2c3d', differences: 4, sections: [] };
  const detail = (pane?: 'setup') => renderToStaticMarkup(<Dashboard state={{ ...state, repos: [{ ...full, setup }] }}
    route="repo" folder="atlas" pane={pane} error="" now={6000} />).replaceAll('<!-- -->', '');
  expect(detail()).toContain('aria-pressed="false">Setup · 4 differ</button>');
  expect(detail()).not.toContain('<aside class="pane"');
  expect(detail('setup')).toContain('aria-pressed="true"');
  expect(detail('setup')).toContain('<aside class="pane" aria-label="Setup">');
});

it('starts agents in one click and moves live issues into In work', () => {
  const tool = (id: 'claude' | 'codex', on = true) => ({ id, name: id, state: on ? 'on' as const : 'off' as const, plugins: { state: 'match' as const } });
  const detail = (codex: boolean, sessions: Session[] = []) => renderToStaticMarkup(<Dashboard state={{ ...state, repos: [full], sessions,
    tools: { rows: [tool('claude'), tool('codex', codex)] } }} route="repo" folder="atlas" error="" now={6000} hash="#secret" />).replaceAll('<!-- -->', '');
  const page = detail(true);
  expect([...page.matchAll(/>(Start|Resume|Plan)<\/button>/g)].map(match => match[1])).toEqual(['Start', 'Resume', 'Start']);
  expect(page.indexOf('>Start</button>')).toBeGreaterThan(page.indexOf('Next up'));
  expect(page).toContain('title="Start work on #9 with a background Claude agent. This uses tokens."');
  expect(page).toContain('aria-label="Agent for Start and Resume"');
  expect(detail(false)).not.toContain('aria-label="Agent for Start and Resume"');
  const session: Session = { host: 'codex', id: 'a', state: 'waiting', group: 'needs-input', last: 'waiting', at: 0, repo: 'atlas', issue: 7, limited: false };
  const live = detail(true, [session]);
  expect(live).toContain('<span class="status asking">Waiting for you</span>');
  expect(live).not.toContain('>Resume</button>');
  expect(detail(true, [{ ...session, limited: true }])).toContain('>Resume</button>');
  for (const [group, label] of [['working', 'Working'], ['needs-input', 'Waiting for you'], ['review', 'Idle']] as const) {
    const active = detail(true, [{ ...session, issue: 9, group }]);
    expect(active).toContain('In work · 2');
    expect(active).toContain('Not started · 0');
    expect(active).toMatch(new RegExp(`<span class="status \\w+">${label}</span>`));
    expect(active).not.toContain('>Start</button>');
  }
  for (const ended of [{ ...session, issue: 9, group: 'completed' as const, state: 'ended' as const }, { ...session, issue: 9, limited: true }, { ...session, issue: 9, repo: 'other' }]) {
    const inactive = detail(true, [ended]);
    expect(inactive).toContain('In work · 1');
    expect(inactive).toContain('Not started · 1');
    expect(inactive).toContain('>Start</button>');
  }
});

it('names a review on the repo row and offers no second start on finished work', () => {
  const session: Session = { host: 'claude', id: 'a', state: 'working', group: 'working', last: 'working', at: 0, repo: 'atlas', issue: 9, limited: false };
  const detail = (more: Partial<Session>) => renderToStaticMarkup(<Dashboard state={{ ...state, repos: [full], sessions: [{ ...session, ...more }] }}
    route="repo" folder="atlas" error="" now={6000} />).replaceAll('<!-- -->', '');
  expect(detail({ phase: 'code-review' })).toContain('<span class="status running">Code review</span>');
  const done = detail({ phase: 'done', group: 'completed' });
  expect(done).toContain('<span class="status muted">Done</span>');
  expect(done).not.toContain('>Start</button>');
});

it('shows overlaps and warns before Work even if shared files merge cleanly', () => {
  const shared = [{ path: 'map.py', branches: ['one', 'two'] }];
  const flights = { branches: ['one', 'two'].map(name => ({ name, files: ['map.py'] })), shared, conflicts: [] };
  const next = { ...state, repos: [{ ...full, flights }] };
  const page = renderToStaticMarkup(<Dashboard state={next} route="repo" folder="atlas" error="" now={6000} />);
  for (const text of ['Files in flight', 'Shared', 'map.py', 'one · two']) expect(page).toContain(text);
  expect(render(next, 'repos')).not.toContain('conflict');
  expect(workWarning(issue, full)).toBeUndefined();
  expect(workWarning({ ...issue, overlaps: shared }, full)).toContain('map.py (one, two)');
  const conflict = { branches: ['one', 'two'] as [string, string], files: ['map.py'], since: 42 };
  const clashing = { ...full, flights: { ...flights, conflicts: [conflict] } };
  // One of the two merges first, so nobody has to do anything yet.
  expect(render({ ...state, repos: [clashing] }, 'repos')).not.toContain('conflict');
  const detail = renderToStaticMarkup(<Dashboard state={{ ...state, repos: [clashing] }} route="repo" folder="atlas" error="" now={6000} />);
  expect(detail).toContain('Same lines');
  expect(detail).toContain('The one that merges second takes the first one in');
  const stuck = { ...clashing, prs: [{ ...pr, head: 'h', base: 'main', conflicts: true }] };
  expect(render({ ...state, repos: [stuck] }, 'repos')).toContain('2 · 1 conflict');
  const conflictFixes = [{ pr: 8, head: 'h', issue: 7, stage: 'fixing' as const, attempts: 1, limit: 5 }];
  expect(render({ ...state, repos: [{ ...stuck, conflictFixes }] }, 'repos')).not.toContain('conflict');
  // A phone's card tells the same.
  const card = (repo: State['repos'][number]) => renderToStaticMarkup(<Dashboard state={{ ...state, repos: [repo] }} route="repos" error="" now={6000} narrow />);
  expect(card(stuck)).toContain('1 conflict');
  for (const quiet of [clashing, { ...stuck, conflictFixes }]) expect(card(quiet)).not.toContain('conflict');
});

it('asks before Work during a delayed scan and confirms the named paths when it finishes', () => {
  for (const pending of [true, false]) {
    const start = vi.fn<Launch>(async () => ({ message: 'started' }));
    let clicked = false;
    let shown: ReturnType<typeof useStart> | undefined;
    const request = { action: 'work' as const, folder: 'atlas', host: 'codex' as const, number: 9 };
    function Harness() {
      shown = useStart(start, vi.fn(), vi.fn());
      if (!clicked) {
        clicked = true;
        const overlaps = pending ? undefined : [{ path: 'map.py', branches: ['issue/2-map'] }];
        shown.start(request, workWarning({ ...issue, number: 9, overlaps }, { ...repo, flightPending: pending }));
      }
      return shown.dialog ?? null;
    }
    const page = renderToStaticMarkup(<Harness />);
    expect(page).toContain(pending ? 'Branch checks are still running' : 'map.py (issue/2-map)');
    shown!.dialog!.props.onAnswer(false);
    expect(start).not.toHaveBeenCalled();
    shown!.dialog!.props.onAnswer(true);
    expect(start).toHaveBeenCalledExactlyOnceWith(request);
  }
});
