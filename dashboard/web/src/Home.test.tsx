import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { ago, stateName, waitText } from './sessions';
import { RepoCard } from './RepoCard';
import type { Route } from './routes';
import type { InboxItem, Pr, Repo, Session, State, WorkIssue } from './state';
import { ViewContext } from './phone';
import type { ReviewActions } from './Review';
import { useWork, type TalkActions, type Work } from './useWork';
import { workItems } from './work';
import { ClearEnded } from './WorkRow';

const session = (id: string, group: Session['group'], more: Partial<Session> = {}): Session => ({
  host: 'claude', id, group, state: 'working', last: 'working', at: 0, repo: 'atlas', limited: false, ...more,
});
const issue = (number: number, more: Partial<WorkIssue> = {}): WorkIssue => ({ number, title: `Issue ${number}`,
  url: `https://example.test/issues/${number}`, labels: [], assignees: [], milestone: '', createdAt: '', status: '', inWork: false, notes: [], ...more });
const pr = (merge: Pr['merge'], more: Partial<Pr> = {}): Pr => ({ number: 4, title: 'Change', branch: 'issue/3-x', base: 'main',
  url: 'https://example.test/pull/4', head: 'abc', author: 'me', review: '', checks: 'pass', isDraft: false, conflicts: false,
  behind: false, mergeState: 'CLEAN', closes: [], labels: ['merge:auto'], merge, ...more });
const repo = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas', fetchedAt: 1 };
const state: State = { sample: true, repos: [repo], updated: 1000, error: '', homeView: 'list' };
const render = (more: Partial<State>, route: Route = 'home', at: Partial<Parameters<typeof Dashboard>[0]> = {}) => renderToStaticMarkup(
  <Dashboard state={{ ...state, ...more }} route={route} error="" now={120000} hash="#secret" {...at} />).replaceAll('<!-- -->', '');
/** The buttons and button-like links of a page's rows, in order. */
const actions = (page: string) => [...page.replace(/<section class="drop".*?<\/section>/gs, '').matchAll(/<div class="row-actions">.*?<\/div>(?=<\/li>)/g)]
  .map(([row]) => [...row.matchAll(/<(?:button|a)\b([^>]*)>([^<]*)/g)].map(([, attributes, text]) =>
    [text, attributes.includes('primary') && 'main', attributes.includes('disabled') && 'disabled'].filter(Boolean).join(' ')));

it('offers batch controls alongside other requests, previews the scope and confirms the displayed batch', () => {
  const current: Repo = { ...repo, issues: [issue(1), issue(2), issue(3)], batch: {
    id: 'a', folder: 'atlas', host: 'claude', at: 1, issues: [
      { number: 1, title: 'One', after: [], lane: 0, state: 'started', status: 'asks', reason: 'stopped', ask: { kind: 'stopped', since: 1 } },
      { number: 2, title: 'Two', after: [{ number: 1, why: 'link' }], lane: 1, state: 'waiting', status: 'waiting', reason: 'waits' },
      { number: 3, title: 'Three', after: [], lane: 0, state: 'started', status: 'running', reason: 'working' },
    ] } };
  const page = render({ repos: [current], sessions: [session('x', 'needs-input', { issue: 1, actions: ['terminal'] })],
    inbox: [{ id: 'a', kind: 'batch', number: 1, repo: 'atlas', since: 1, title: 'Job stopped', action: { type: 'repo', folder: 'atlas' } }] }, 'list');
  expect(actions(page)).toEqual([['Open terminal main', 'Defer…', 'Stop batch…']]);
  for (const defer of [1, undefined]) {
    let shown: Work | undefined;
    const resolveBatch = vi.fn(async () => 'done');
    function Harness() {
      const work = useWork([current], [], { resolveBatch, dismiss: vi.fn(), clear: vi.fn(), act: vi.fn(), start: vi.fn(), merge: vi.fn(), talk: {} as TalkActions, reviews: {} as ReviewActions });
      if (!shown) work.resolveBatch(current, defer);
      shown = work;
      return work.dialog;
    }
    const question = renderToStaticMarkup(<Harness />);
    expect(question).toContain(defer ? 'Defer #1 and #2' : 'Stop the batch in atlas for #1, #2, and #3');
    if (defer) expect(question).not.toContain('#3');
    expect(question).toContain('stay open');
    shown!.dialog!.props.onAnswer(false);
    expect(resolveBatch).not.toHaveBeenCalled();
    shown!.dialog!.props.onAnswer(true);
    expect(resolveBatch).toHaveBeenCalledExactlyOnceWith('atlas', defer
      ? { id: 'a', defer: 1, affected: [1, 2] } : { id: 'a', stop: true, affected: [1, 2, 3] });
  }
});

it('shows a New session on its issue row on Home and the repo page', () => {
  const current = { repos: [{ ...repo, issues: [issue(7)] }],
    sessions: [session('a', 'working', { name: 'atlas: Fix it', title: 'Fix it', issue: 7, actions: ['terminal'] })] };
  for (const page of [render(current), render(current, 'repo', { folder: 'atlas' })]) {
    expect(page).toContain('>Issue 7</a>');
    expect(page).toContain('class="tool claude">Claude');
    expect(page).not.toContain('>Fix it</span>');
    expect(actions(page)).toEqual([['Open terminal']]);
  }
});

it('starts issues, reaches agents, merges and opens mockups from one screen', () => {
  const page = render({
    repos: [{ ...repo, issues: [issue(1), issue(3, { inWork: true }), issue(5), issue(6), issue(7, { inWork: true })], prs: [pr({ state: 'ready', reasons: [] })] }],
    sessions: [session('a', 'needs-input', { issue: 5, state: 'waiting', notification: 'permission_prompt', actions: ['terminal', 'stop'] }),
      session('b', 'needs-input', { issue: 6, phase: 'mockups', mockupsUrl: 'https://example.test/m', actions: ['terminal'] }),
      session('c', 'review', { issue: 3, phase: 'pr-open', pr: 4 })],
    inbox: [{ id: 'agent-waiting:claude:a', kind: 'agent-waiting', repo: 'atlas', number: 5, title: 'Claude is waiting', since: 9, action: { type: 'agents' } },
      { id: 'mockups:https://example.test/m', kind: 'mockups', repo: 'atlas', number: 6, title: 'Mockups to approve', since: 8, action: { type: 'link', url: 'https://example.test/m' } }],
  });
  expect(actions(page)).toEqual([['Open terminal main', 'Stop…'], ['Review mockups main', 'Open terminal'], ['Merge', 'Review'], ['Resume'], ['Start']]);
  expect([...page.matchAll(/data-row="([^"]+)"/g)].map(([, key]) => key)).toEqual(['atlas#5', 'atlas#6', 'atlas#3', 'atlas#7', 'atlas#1']);
  expect(page).toContain('Needs you · 2');
  for (const text of ['Waiting for permission', 'Mockups to review', '>Review mockups</button>',
    '✓ ready to merge', 'title="Start work on #1 with a background Claude agent. This uses tokens."']) expect(page).toContain(text);
});

it('keeps the work of each repo on its own card', () => {
  const garden = { ...repo, folder: 'garden', issues: [issue(2), issue(8)] };
  const page = render({ repos: [garden, { ...repo, issues: [issue(1)] }], sessions: [session('a', 'working', { issue: 9 }), session('b', 'working', { repo: undefined, folder: 'notes' })] });
  const cards = page.split('<section class="repo-block"').slice(1).map(card => [/aria-label="(\w+)"/.exec(card)![1], [...card.matchAll(/data-row="([^"]+)"/g)].map(([, key]) => key)]);
  expect(cards).toEqual([['atlas', ['atlas#9', 'atlas#1']], ['garden', ['garden#2']], ['Elsewhere', ['session:claude:b']]]);
  // Home stays marked in the sidebar.
  expect(page).toMatch(/href="\/#secret" aria-current="page"[^>]*><span>Home/);
});

it('a filter opens what is folded, and the name of a repo shows all of it', () => {
  const current: Repo = { ...repo, issues: [issue(1), issue(2, { title: 'Draw the coast' }), issue(3)] };
  const card = (text: string) => {
    function Harness() {
      const work = useWork([current], ['claude'], { act: vi.fn(), start: vi.fn(), merge: vi.fn(), resolveBatch: vi.fn(), dismiss: vi.fn(), clear: vi.fn(), talk: {} as TalkActions, reviews: {} as ReviewActions });
      return <RepoCard repo={current} items={workItems({ repos: [current] })} sessions={[]} work={work} actions={{ mergeReady: vi.fn(), stopMergeReady: vi.fn() }}
        now={0} text={text} hash="" onGo={vi.fn()} onSession={vi.fn()} />;
    }
    return [...renderToStaticMarkup(<Harness />).matchAll(/data-row="([^"]+)"/g)].map(([, key]) => key);
  };
  expect(card('')).toEqual(['atlas#1']);
  expect(card('ATL')).toEqual(['atlas#1']);
  expect(card('coast')).toEqual(['atlas#2']);
  expect(card('nowhere')).toEqual([]);
});

it('offers Merge ready from two ready pull requests on, and a batch from two issues on', () => {
  const ready = (number: number) => pr({ state: 'ready', reasons: [] }, { number, branch: `x${number}`, labels: ['merge:manual'], author: 'me' });
  const card = (prs: Pr[], issues: WorkIssue[], more: Partial<Repo> = {}) => render({ repos: [{ ...repo, viewer: 'me', defaultBranch: 'main', prs, issues, ...more }] });
  expect(card([ready(4)], [issue(1)])).not.toMatch(/Merge ready ·|Start batch/);
  const page = card([ready(4), ready(5)], [issue(1), issue(2)]);
  expect(page).toContain('Merge ready · 2');
  expect(page).toContain('>Start batch</button>');
  const batch = { id: 'a', folder: 'atlas', host: 'claude' as const, at: 1, issues: [{ number: 1, title: 'One', after: [], lane: 0, state: 'merged' as const, status: 'done' as const, reason: 'merged' }] };
  const running = card([], [issue(1), issue(2)], { batch });
  expect(running).toContain('Batch: 1 of 1 merged');
  expect(running).not.toContain('Start batch');
});

it('says so when there is nothing to show', () => {
  const quiet = { repos: [{ ...repo, issues: [issue(1)] }], inbox: [] };
  expect(render(quiet)).toContain('✓ Nothing needs you right now.');
  expect(render(quiet)).not.toContain('count badge');
  expect(render(quiet)).toContain('agent-events plugin');
  expect(render({ sessions: [session('a', 'working')] })).not.toContain('agent-events plugin');
  expect(render({ repos: [{ ...repo, fetchedAt: undefined }] })).toContain('Waiting for GitHub…');
});

it('suggests one issue and folds the others', () => {
  const repos = [{ ...repo, issues: Array.from({ length: 12 }, (_, index) => issue(index + 1)) }];
  expect(actions(render({ repos }))).toEqual([['Start']]);
  expect(render({ repos })).toMatch(/aria-expanded="false">11 more issues not started/);
  expect(actions(render({ repos }, 'list', { row: 'atlas#5' }))).toHaveLength(12);
});

it('offers only the actions of each session, the rare ones in a menu', () => {
  const row = (more: Partial<Session>) => render({ sessions: [session('a', 'working', more)] }, 'list');
  expect(actions(row({}))).toEqual([[]]);
  expect(actions(row({ actions: ['terminal', 'stop', 'transcript'] }))).toEqual([['Transcript', 'Open terminal', 'Stop…', 'Open transcript folder']]);
  // Only while it works is there something to follow.
  expect(actions(row({ group: 'review', actions: ['terminal', 'transcript'] }))).toEqual([['Open terminal', 'Transcript', 'Open transcript folder']]);
  expect(row({ actions: ['terminal'] })).not.toContain('<details class="menu"');
  expect(row({ host: 'codex', actions: ['terminal', 'stop'] })).toContain('without interrupting');
  expect(row({ host: 'codex', actions: ['terminal'] })).not.toContain('without interrupting');
  expect(row({ host: 'codex', limited: true, actions: ['dismiss'] })).toContain('does not stop Codex');
});

it('on a phone a transcript stands where the terminal does, and nothing opens a window on the computer', () => {
  const sessions = [session('a', 'working', { issue: 7, actions: ['terminal', 'stop', 'transcript'] })];
  for (const at of [{ phone: true }, { narrow: true }]) {
    const page = render({ sessions }, 'list', at);
    expect(actions(page)[0].slice(0, 1)).toEqual(['Transcript']);
    expect(page).toContain('href="/agents/claude/a#secret"');
    expect(actions(page)[0]).toContain('Stop…');
    for (const text of ['Open terminal', 'Open transcript folder', 'Notifications:']) expect(page).not.toContain(text);
  }
  // The way to an agent that only its terminal can answer is still the row's main button.
  const asking = [session('a', 'needs-input', { issue: 7, notification: 'permission_prompt', actions: ['terminal', 'transcript'] })];
  expect(actions(render({ sessions: asking }, 'list', { phone: true }))).toEqual([['Transcript main']]);
  // Without a transcript there is nothing to open.
  expect(actions(render({ sessions: [session('a', 'working', { actions: ['terminal', 'stop'] })] }, 'list', { phone: true }))).toEqual([['Stop…']]);
});

it('Stop, Merge and Resume for a conflict ask on a phone as they do on the computer', () => {
  const act = vi.fn(async () => 'stopped'), merge = vi.fn(), start = vi.fn();
  const mine = session('a', 'working', { issue: 4, actions: ['stop'] });
  const current = { ...repo, prs: [pr({ state: 'ready', reasons: [] })] };
  for (const step of [(work: Work) => work.act(mine, 'stop'), (work: Work) => work.ask({ folder: 'atlas', number: 4 }),
    (work: Work) => work.fix({ type: 'conflict', folder: 'atlas', conflict: { branches: ['issue/4-x', 'issue/5-y'], files: ['a.py'], since: 0 }, issues: [4] }, 4)]) {
    let shown: Work | undefined;
    function Harness() {
      const work = useWork([current], ['claude'], { act, merge, start, resolveBatch: vi.fn(), dismiss: vi.fn(), clear: vi.fn(), talk: {} as TalkActions, reviews: {} as ReviewActions });
      if (!shown) step(work);
      shown = work;
      return work.dialog;
    }
    const question = renderToStaticMarkup(<ViewContext.Provider value={{ narrow: true, away: true, onSearch: () => {}, onBack: () => {} }}><Harness /></ViewContext.Provider>);
    expect(question).toMatch(/role="alertdialog" aria-label="(Stop Claude on atlas #4|[^"]*#4)/);
  }
  expect([act.mock.calls, merge.mock.calls, start.mock.calls]).toEqual([[], [], []]);
});

it('an address can lead to a row, also to a finished one', () => {
  const page = (row?: string) => render({ sessions: [session('a', 'completed', { issue: 7, state: 'ended' }), session('b', 'working', { issue: 8 })] }, 'list', { row });
  expect(page('atlas#8')).toMatch(/class="work named" data-row="atlas#8"/);
  expect(page('atlas#8')).not.toContain('data-row="atlas#7"');
  expect(page('atlas#7')).toMatch(/class="work named" data-row="atlas#7"/);
  expect(page('atlas#7')).toContain('All closed issues on GitHub');
  expect(page()).not.toContain('named');
});

it('clears the ended sessions of a list at once, and only those', () => {
  const over = { state: 'ended' } as const;
  const sessions = [session('a', 'completed', { issue: 7, ...over }), session('b', 'completed', { issue: 7, ...over }), session('c', 'completed', { issue: 8, phase: 'done' }),
    session('d', 'completed', { issue: 9, ...over, terminal: true }), session('e', 'completed', { repo: undefined, folder: 'notes', ...over })];
  const page = render({ sessions }, 'list', { row: 'atlas#7' });
  const [card, elsewhere] = page.split('aria-label="Elsewhere"');
  expect(card).toContain('>Clear 2 ended sessions</button>');
  expect(elsewhere).toContain('>Clear 1 ended session</button>');
  expect(render({ sessions: sessions.slice(2, 4) }, 'list', { row: 'atlas#8' })).not.toContain('>Clear ');

  const clear = vi.fn(async () => 'Cleared 2 ended sessions');
  function Harness() {
    const work = useWork([repo], ['claude'], { clear, act: vi.fn(), merge: vi.fn(), start: vi.fn(), resolveBatch: vi.fn(), dismiss: vi.fn(), talk: {} as TalkActions, reviews: {} as ReviewActions });
    const button = ClearEnded({ items: workItems({ repos: [repo], sessions: sessions.slice(0, 4) }), work });
    if (!clear.mock.calls.length) button!.props.onClick();
    return button;
  }
  renderToStaticMarkup(<Harness />);
  expect(clear).toHaveBeenCalledExactlyOnceWith([sessions[0], sessions[1]]);
});

it('tells two agents on one issue apart', () => {
  const page = render({ sessions: [session('a', 'working', { issue: 7, phase: 'fixing-ci', at: 2, actions: ['terminal', 'stop'] }),
    session('b', 'working', { issue: 7, at: 1, actions: ['terminal', 'stop'] })] }, 'list');
  expect(page.match(/data-row=/g)).toHaveLength(1);
  for (const text of ['Stop…<span class="muted"> Claude · Fixing CI</span>', 'Open terminal<span class="muted"> Claude · Working</span>']) expect(page).toContain(text);
});

it('offers no second agent while one holds the issue, and says why a pull request cannot merge', () => {
  const page = (merge: Pr['merge'], more: Partial<Session>) => render({ repos: [{ ...repo, issues: [issue(3)], prs: [pr(merge)] }],
    sessions: [session('a', 'review', { issue: 3, ...more })] }, 'list');
  expect(actions(page({ state: 'blocked', reasons: ['draft'] }, {}))).toEqual([['Merge disabled', 'Review']]);
  expect(page({ state: 'blocked', reasons: ['draft'] }, {})).toContain('✗ blocked: draft');
  expect(actions(page({ state: 'ready', reasons: [] }, { state: 'ended', group: 'completed' }))).toEqual([['Merge', 'Review', 'Resume']]);
  expect(actions(page({ state: 'ready', reasons: [] }, { limited: true }))).toEqual([['Merge', 'Review', 'Resume']]);
});

it('names each phase', () => {
  const rows: [Session['phase'], string][] = [['plan-review', 'Plan review'], ['code-review', 'Code review'], ['fixing-ci', 'Fixing CI'],
    ['mockups', 'Mockup review'], ['pr-open', 'PR open'], ['done', 'Done'], ['idle', 'Idle'], ['stalled', 'Stalled'], ['unknown', 'Activity unknown']];
  for (const [phase, text] of rows) expect(stateName(session('a', 'review', { phase }))).toBe(text);
  for (const [merged, text] of [[true, 'PR #7 merged'], [false, 'PR #7 closed']] as const) {
    expect(stateName(session('a', 'completed', { phase: 'pr-closed', closedPr: { number: 7, merged, branch: 'issue/3-x' } }))).toBe(text);
  }
  expect(stateName(session('a', 'completed', { state: 'ended', last: 'moved to a terminal' }))).toBe('Moved to terminal');
  expect(stateName(session('a', 'completed', { state: 'ended', last: 'ended' }))).toBe('Session ended');
  expect(stateName(session('a', 'needs-input', { notification: 'elicitation_dialog' }))).toBe('Asking a question');
  expect(stateName(session('a', 'needs-input', { notification: 'idle_prompt' }))).toBe('Waiting for you');
  expect([ago(0, 5000), ago(0, 7200000), ago(0, 3 * 86400000)]).toEqual(['5 s ago', '2 h ago', '3 d ago']);
});

it('says what an agent waits on, or that it waits on nothing', () => {
  const now = 100 * 60_000;
  const text = (waits: Session['waits'], more: Partial<Session> = {}) => waitText(session('a', 'working', { waits, ...more }), now);
  const reviewer = { id: 'r', kind: 'subagent', type: 'py-flow:reviewer', state: 'running' } as const;
  const since = now - 4 * 60_000;
  expect(text({ state: 'running', on: reviewer, since })).toBe('Waiting on reviewer, 4 min');
  expect(text({ state: 'running', on: { ...reviewer, type: 'general-purpose' }, more: 2, since })).toBe('Waiting on a subagent and 2 more, 4 min');
  expect(text({ state: 'running', on: { id: 'c', kind: 'command', state: 'running' }, since })).toBe('Waiting on a background command, 4 min');
  expect(text({ state: 'running', since })).toBe('Something it started still runs');
  expect(text({ state: 'waking', on: { ...reviewer, state: 'finished', endedAt: since } })).toBe('Reviewer finished, its next turn should start');
  expect(text({ state: 'stalled', on: { ...reviewer, state: 'failed', endedAt: since } })).toBe('Reviewer failed 4 min ago, but no turn followed');
  expect(text({ state: 'stalled', on: { ...reviewer, state: 'stopped' } })).toBe('Reviewer is gone, but no turn followed');
  expect(text({ state: 'none', since })).toBe('Not waiting on anything for 4 min');
  expect(text({ state: 'none', since, scheduled: true })).toBe('Waiting on a scheduled wake-up');
  expect(text({ state: 'unknown', since })).toBe("Can't tell whether it waits on anything");
  // It waits for the owner, or it is over.
  expect(text({ state: 'none', since }, { group: 'needs-input', phase: 'mockups' })).toBeUndefined();
  expect(text({ state: 'none', since }, { group: 'needs-input', phase: 'idle' })).toBe('Not waiting on anything for 4 min');
  expect(text({ state: 'none', since }, { group: 'completed' })).toBeUndefined();
});

it('a stalled agent asks for the owner and its main button goes on', () => {
  const work = [{ id: 'r', kind: 'subagent', type: 'py-flow:reviewer', state: 'failed', startedAt: 0, endedAt: 60_000 }] as const;
  const stalled = session('a', 'needs-input', { issue: 3, state: 'finished', phase: 'stalled', actions: ['terminal'], replies: true, message: 'Wait',
    work: [...work], waits: { state: 'stalled', on: work[0], since: 60_000 } });
  const page = render({ repos: [{ ...repo, issues: [issue(3, { inWork: true })] }], sessions: [stalled],
    inbox: [{ id: 'agent-stalled:claude:a:60000', kind: 'agent-stalled', repo: 'atlas', number: 3, title: 'Claude stalled', since: 60_000, action: { type: 'agents' } }] });
  expect(page).toContain('<span class="status asking">Stalled</span>');
  expect(page).toContain('Reviewer failed 1 min ago, but no turn followed');
  expect(page).toMatch(/class="primary small"[^>]*>Continue</);
  expect(page).not.toContain('Claude stalled');
});

it('an agent that needs the owner to go on shows its request, but a pull request that can merge comes first', () => {
  const blocked = session('a', 'needs-input', { issue: 3, state: 'finished', phase: 'blocked', at: 5, actions: ['terminal', 'stop'], replies: true,
    message: 'Please run the deploy script.', waits: { state: 'stalled', since: 0 } });
  const inbox: InboxItem[] = [{ id: 'agent-blocked:claude:a:5', kind: 'agent-blocked', repo: 'atlas', number: 3, title: 'Claude needs you to go on', since: 5, action: { type: 'agents' } }];
  const page = render({ repos: [{ ...repo, issues: [issue(3, { inWork: true })] }], sessions: [blocked], inbox });
  expect(page).toContain('Needs you · 1');
  expect(page).toContain('<span class="status asking">Waiting for you</span>');
  expect(page).toContain('Please run the deploy script.');
  expect(page).toMatch(/class="primary small"[^>]*>Continue</);
  expect(page).not.toContain('but no turn followed');
  expect(page).not.toContain('Claude needs you to go on');
  expect(page).not.toContain('>Dismiss<');
  const dismissable = render({ repos: [{ ...repo, issues: [issue(3, { inWork: true })] }], sessions: [{ ...blocked, actions: ['terminal', 'dismiss'] }], inbox });
  // A button on the row, and not a second time in its menu.
  expect(dismissable.split('>Dismiss<')).toHaveLength(2);
  const gone = render({ repos: [{ ...repo, issues: [issue(3, { inWork: true })] }], sessions: [{ ...blocked, phase: 'stalled', actions: ['terminal', 'hide'] }], inbox: [] });
  expect(gone).toMatch(/<button[^>]*title="Takes it off the page[^>]*>Dismiss</);
  const mergeable = render({ repos: [{ ...repo, issues: [issue(3, { inWork: true })], prs: [pr({ state: 'ready', reasons: [] }, { labels: ['merge:manual'] })] }], sessions: [blocked],
    inbox: [...inbox, { id: 'pr-ready:atlas#4', kind: 'pr-ready', repo: 'atlas', number: 4, title: 'Change', since: 9, action: { type: 'merge', folder: 'atlas', number: 4, head: 'abc' } }] });
  expect(mergeable).toContain('<span class="status passing">Ready to merge</span>');
  expect(mergeable).toMatch(/class="[^"]*primary[^"]*"[^>]*>Merge</);
  expect(mergeable).not.toMatch(/class="primary small"[^>]*>Continue</);
});

it('stops an agent only after the owner confirms', () => {
  const act = vi.fn(async () => 'Stopped');
  let shown: Work | undefined;
  let clicked = false;
  let running: Session['work'] = [];
  function Harness() {
    shown = useWork([repo], ['claude'], { act, resolveBatch: vi.fn(), dismiss: vi.fn(), clear: vi.fn(), start: vi.fn(), merge: vi.fn(), talk: {} as TalkActions, reviews: {} as ReviewActions });
    if (!clicked) { clicked = true; shown.act(session('a', 'working', { issue: 7, work: running }), 'stop'); }
    return shown.dialog ?? null;
  }
  expect(renderToStaticMarkup(<Harness />)).toContain('Stop Claude on atlas #7? This interrupts its work.');
  clicked = false;
  running = [{ id: 'r', kind: 'subagent', type: 'Explore', state: 'running' }, { id: 'c', kind: 'command', state: 'running' }, { id: 'd', kind: 'command', state: 'running' }];
  expect(renderToStaticMarkup(<Harness />)).toContain('It also ends what it still runs: Explore and a background command (2).');
  const dialog = shown!.dialog!;
  dialog.props.onAnswer(false);
  expect(act).not.toHaveBeenCalled();
  dialog.props.onAnswer(true);
  expect(act).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'a' }), 'stop');
});

it('finished work is folded away', () => {
  const page = render({ sessions: [session('a', 'completed', { state: 'ended', last: 'ended' })] });
  expect(page).toMatch(/aria-expanded="false">Finished · 1<\/button>/);
  expect(page).not.toContain('data-row=');
});

it('an Inbox kind without a label still shows', () => {
  const later: InboxItem = { id: 'd', kind: 'later-kind' as InboxItem['kind'], place: 'notes', title: 'Something new', since: 1000,
    action: { type: 'link', url: 'https://example.test/log' } };
  const page = render({ inbox: [later] }, 'list');
  for (const text of ['later-kind', 'Something new', 'notes', 'https://example.test/log']) expect(page).toContain(text);
});

it('explains a batch usage wait with a link to the repo and no job controls', () => {
  const page = render({ inbox: [{ id: 'batch-limit:one', kind: 'batch-limit', repo: 'atlas', since: 1,
    title: 'Claude 5-hour 81% used, above 80%', action: { type: 'repo', folder: 'atlas' } }] }, 'list');
  for (const part of ['Batch waiting', 'Claude 5-hour 81% used', '/repos/atlas#secret', 'Open repo']) expect(page).toContain(part);
  expect(page).not.toMatch(/Defer…|Stop batch…/);
});

it('warns on individual starts without replacing the file overlap check or adding a confirmation', async () => {
  const usage: State['usage'] = { tokens: [], limits: [{ id: 'claude', name: 'Claude', state: 'ok', windows: [
    { id: 'five', label: '5-hour', minutes: 300, remaining: 15, readAt: 0 }] }] };
  const page = render({ usage, repos: [{ ...repo, issues: [issue(1)] }] });
  expect(page).toContain('Claude 5-hour 85% used (above 80%)');
  expect(actions(page)).toEqual([['Start']]);
  const start = vi.fn(async () => ({ message: 'Started' }));
  function Harness({ overlap }: { overlap: boolean }) {
    const work = useWork([repo], ['claude'], { start, merge: vi.fn(), resolveBatch: vi.fn(), dismiss: vi.fn(), clear: vi.fn(), act: vi.fn(), talk: {} as TalkActions, reviews: {} as ReviewActions }, [], usage);
    if (!work.busy && !work.dialog) work.start(repo, issue(1, overlap ? { overlaps: [{ path: 'map.py', branches: ['one'] }] } : {}), 'work');
    return work.dialog ?? null;
  }
  expect(renderToStaticMarkup(<Harness overlap={false} />)).toBe('');
  await vi.waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith({ host: 'claude', folder: 'atlas', number: 1, action: 'work' }));
  expect(renderToStaticMarkup(<Harness overlap />)).toContain('map.py (one)');
  expect(start).toHaveBeenCalledTimes(1);
});

it('Home shows the bars of Usage, and a phone below the solar scene one line per CLI', () => {
  const now = 120_000;
  const minute = 60_000;
  const window = (more: object = {}) => ({ id: 'five', label: '5-hour', minutes: 300, remaining: 64, resetsAt: now + 130 * minute, readAt: now, ...more });
  const row = (id: 'claude' | 'codex' | 'antigravity', name: string, on = true) => ({ id, name, state: on ? 'on' as const : 'off' as const, plugins: { state: 'match' as const } });
  const rows = [row('claude', 'Claude Code'), row('codex', 'Codex CLI')];
  const bars = (page: string) => /<section class="meters".*?Past usage<\/a><\/section>/s.exec(page)?.[0] ?? '';
  const line = (page: string) => /<a class="limits-line".*?<\/a>/s.exec(page)?.[0] ?? '';
  const both = { tools: { rows }, usage: { tokens: [], limits: [
    { id: 'claude' as const, name: 'Claude Code', state: 'ok' as const, windows: [window(), window({ id: 'week', label: 'Weekly', minutes: 10080, remaining: 12, readAt: now - 65 * minute })] },
    { id: 'codex' as const, name: 'Codex CLI', state: 'ok' as const, windows: [window({ remaining: 100, resetsAt: 1, resetSinceReading: true })] }] } };
  const shown = bars(render(both));
  for (const text of ['href="/usage#secret"', '>Claude Code</h2>', 'aria-label="Claude Code 5-hour"', 'style="width:64%"', '<strong>64%</strong> left', 'resets in 2h 10m',
    '<strong>12%</strong> left', 'read 1h ago', '>Codex CLI</h2>', 'style="width:100%"']) expect(shown).toContain(text);
  expect(shown.match(/read \d/g)).toHaveLength(1);
  const one = render({ tools: { rows: [rows[0], row('codex', 'Codex CLI', false)] }, usage: { tokens: [], limits: [both.usage.limits[0], { ...both.usage.limits[1], state: 'off', windows: [] }] } });
  expect(one).not.toContain('Start with');
  expect(bars(one)).toContain('64%');
  expect(bars(one)).not.toContain('Codex');
  const failed = { tools: { rows: [...rows, row('antigravity', 'Antigravity')] }, usage: { tokens: [], limits: [
    { id: 'claude' as const, name: 'Claude Code', state: 'none' as const, windows: [] }, { id: 'codex' as const, name: 'Codex CLI', state: 'error' as const, message: 'No answer', unknown: ['Weekly'], windows: [window({ readAt: now - 2 * minute })] }] } };
  for (const text of ['No limits reported', 'No answer', '>Antigravity</h2>', 'Reading the limits…']) expect(bars(render(failed))).toContain(text);
  expect(bars(render({}))).toBe('');

  const phone = (more: Partial<State>) => line(render({ ...more, homeView: 'solar' }, 'home', { narrow: true }));
  for (const text of ['href="/usage#secret"', '>Claude</span>', '5-hour <strong>64%</strong>', 'Weekly <strong>12%</strong>', '1h old', '>Codex</span>']) expect(phone(both)).toContain(text);
  for (const text of ['No limits reported', 'Could not read the limits: No answer', '>Antigravity</span><span class="muted">Reading the limits…']) expect(phone(failed)).toContain(text);
  expect(phone(failed).replaceAll(/<[^>]+>|<!-- -->/g, '')).toMatch(/5-hour 64% left\s* · Weekly unknown\s* · 2m old/);
  expect(phone({})).toBe('');
});
