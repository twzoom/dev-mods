import { expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BatchRepos, BatchSection, PlanView, useBatch, type BatchActions } from './Batch';
import { RepoDetail, type RepoActions } from './RepoDetail';
import type { BatchIssueView, BatchPlan, Repo, Session, WorkIssue } from './state';

const issue = (number: number, more: Partial<WorkIssue> = {}): WorkIssue => ({ number, title: `Issue ${number}`, url: `https://github.com/o/r/issues/${number}`,
  labels: ['model:balanced'], assignees: [], milestone: '', createdAt: '', status: '', inWork: false, notes: [], ...more });
const repo: Repo = { folder: 'garden', host: 'github.com', owner: 'o', name: 'r', fetchedAt: 1000,
  issues: [issue(1), issue(2), issue(3, { labels: [] }), issue(4, { inWork: true }), issue(5)] };
const session: Session = { host: 'claude', id: 'a', state: 'working', group: 'working', last: 'working', at: 0, repo: 'garden', issue: 4, limited: false };
const text = (node: ReactNode) => renderToStaticMarkup(node).replaceAll('<!-- -->', '');
const waiting = { state: 'waiting' as const };
const plan: BatchPlan = { issues: [
  { number: 1, title: 'One', after: [], lane: 0, ...waiting }, { number: 3, title: 'Three', after: [], lane: 0, ...waiting },
  { number: 4, title: 'Four', after: [], lane: 0, ...waiting }, { number: 5, title: 'Five', after: [], lane: 0, ...waiting },
  { number: 2, title: 'Two', lane: 1, after: [{ number: 1, why: 'files', files: ['a', 'b', 'c'] }, { number: 3, why: 'link' }, { number: 4, why: 'part' }], ...waiting }] };
const section = (more: object, sessions: Session[] = []) => text(<BatchSection repo={{ ...repo, ...more }} sessions={sessions} now={2_400_000} busy={false}
  hash="#secret" onGo={() => {}} onStop={() => {}} onStart={() => {}} />);

/** Runs the step while rendering, so no DOM is needed, and returns what the hook then shows. */
function use(step: (batch: ReturnType<typeof useBatch>) => void, more: { actions?: Partial<BatchActions>; repo?: Repo; picking?: boolean; auto?: boolean } = {}) {
  let done = false;
  const spies = { onPick: vi.fn(), onNote: vi.fn(), onFailure: vi.fn() };
  let shown: ReturnType<typeof useBatch> | undefined;
  function Harness() {
    shown = useBatch({ repo, sessions: [session], host: 'codex', picking: true, ...more, actions: more.actions as BatchActions, ...spies });
    if (!done) { done = true; step(shown); }
    return <>{shown.control}{shown.bar}{shown.dialog}</>;
  }
  return { page: text(<Harness />), shown: shown!, ...spies };
}

it('picks issues and names how many', () => {
  const { page } = use(batch => { batch.toggle(2); batch.toggle(1); batch.toggle(5); batch.toggle(5); batch.toggle(99); });
  expect(page).toContain('2 issues picked');
  expect(page).toContain('>Cancel</button>');
  expect(use(() => {}).page).toMatch(/class="primary" disabled="">Start batch…/);
  expect(use(() => {}, { picking: false }).page).toContain('>Start batch</button>');
  const batch = { id: 'x', folder: 'garden', host: 'claude' as const, at: 1, issues: [] };
  expect(use(() => {}, { picking: false, repo: { ...repo, batch } }).page).toContain('disabled=""');
  expect(use(() => {}, { picking: false, repo: { ...repo, batch: { ...batch, stopped: 2 } } }).page).not.toContain('disabled=""');
});

it('orders with the chosen agent before it starts, and reports a failure', async () => {
  const actions = { batchPlan: vi.fn(async () => plan), startBatch: vi.fn(async () => 'Batch started') };
  const { shown, onNote, onPick } = use(() => {}, { actions });
  await shown.order([1, 2]);
  expect(actions.batchPlan).toHaveBeenCalledExactlyOnceWith('garden', [1, 2], 'codex');
  expect(actions.startBatch).not.toHaveBeenCalled();
  await shown.start([1, 2]);
  expect(actions.startBatch).toHaveBeenCalledExactlyOnceWith('garden', [1, 2], 'codex');
  expect(onNote).toHaveBeenLastCalledWith('Batch started');
  expect(onPick).toHaveBeenCalledWith(false);
  const failed = use(() => {}, { actions: { startBatch: async () => { throw new Error('The batch could not be saved'); } } });
  await failed.shown.start([1]);
  expect(failed.onFailure).toHaveBeenLastCalledWith('The batch could not be saved');
  expect(failed.onPick).not.toHaveBeenCalled();
});

const room = (id: 'claude' | 'codex', remaining: number, minutes = 300) => ({ id, name: id, state: 'ok' as const,
  windows: [{ id: 'w', label: 'Weekly', minutes, remaining, readAt: 0 }] });

it('with Auto, sends it along and names the pick', async () => {
  const startBatch = vi.fn(async () => 'Batch started');
  const { shown } = use(() => {}, { actions: { startBatch }, auto: true });
  await shown.start([1]);
  expect(startBatch).toHaveBeenCalledExactlyOnceWith('garden', [1], 'codex', true);
  const usage = { tokens: [], limits: [room('claude', 70), room('codex', 40)] };
  const page = text(<PlanView plan={plan} repo={repo} sessions={[session]} host="codex" auto hosts={['claude', 'codex']} usage={usage} now={1} busy={false}
    onStart={() => {}} onAdd={() => {}} onClose={() => {}} />);
  expect(page).toContain('Auto picks the agent at each start, now Claude: most room (Claude 70%, Codex 40% left). Agents run in the background');
  const failed = { ...batch, host: 'codex' as const, auto: true as const, issues: [card(3, { state: 'failed', status: 'asks', reason: 'did not start', ask: { kind: 'failed', since: 0 } })] };
  expect(text(<BatchSection repo={{ ...repo, batch: failed }} sessions={[]} usage={usage} hosts={['claude', 'codex']} now={1} busy={false} hash="" onGo={() => {}} onStop={() => {}} onStart={() => {}} />))
    .toContain('Start a background Claude agent on #3. This uses tokens. Auto: most room (Claude 70%, Codex 40% left).">Start · Claude…</button>');
  expect(section({ batch: { ...failed, issues: [card(1, { ...waiting, status: 'waiting', holder: 'claude', hold: { label: 'Weekly', used: 95, threshold: 90, readAt: 0 } })] } }))
    .toContain('Claude Weekly 95% used');
});

it('shows what starts now, what waits and why', () => {
  const view = (more: Partial<BatchPlan> = {}) => text(<PlanView plan={{ ...plan, ...more }} repo={repo} sessions={[session]} host="codex" busy={false}
    onStart={() => {}} onAdd={() => {}} onClose={() => {}} />);
  const page = view();
  for (const part of ['Codex agents run in the background and use tokens', 'Starts first · 4', 'Then · 1', 'already in work',
    'waits for #1, #3, and #4', '#1: both name a, b and 1 more · #3: depends on it · #4 is its sub-issue', 'Start 3 agents now']) expect(page).toContain(part);
  const capped = view({ atOnce: 3, free: 1 });
  expect(capped).toContain('At most 3 at once');
  expect(capped).toContain('Start 1 agent now');
  expect(capped).toContain('waits for a free place');
  expect(page).not.toContain('does not wait for');
  const warned = view({ warnings: ['#1 depends on #9, which is open and not in the batch'], add: [9] });
  for (const part of ['#1 depends on #9, which is open and not in the batch. The batch does not wait for it.', '>Add #9</button>',
    'Start 3 agents now']) expect(warned).toContain(part);
});

const card = (number: number, more: Partial<BatchIssueView>): BatchIssueView => ({ number, title: `Issue ${number}`, after: [], lane: 0, state: 'started',
  status: 'running', reason: 'Claude is working', ...more });
const batch = { id: 'x', folder: 'garden', host: 'claude' as const, at: 1, issues: [
  card(9, { state: 'merged', status: 'done', reason: 'merged', pr: 31 }), card(4, {}),
  card(3, { state: 'failed', status: 'asks', reason: 'did not start: Workspace not trusted. Run claude there once.', ask: { kind: 'failed', since: 0 } }),
  card(5, { status: 'asks', reason: 'PR #32 is blocked: conflicts', pr: 32, ask: { kind: 'pr', since: 0 } }),
  card(2, { lane: 1, state: 'waiting', status: 'waiting', reason: 'waits for #3', after: [{ number: 9, why: 'link' }, { number: 3, why: 'files', files: ['a.py'] }] })] };

it('counts no immediate starts during a pending read unless both checks are disabled', () => {
  const preview = (weeklyStartBelow: number) => text(<PlanView plan={plan} repo={repo} sessions={[session]} host="codex" busy={false}
    usage={{ limits: [], reading: ['codex'], tokens: [], startLimits: { fiveHourStartBelow: 100, weeklyStartBelow } }}
    onStart={() => {}} onAdd={() => {}} onClose={() => {}} />);
  expect(preview(90)).toContain('Reading Codex limits');
  expect(preview(90)).toContain('>Start batch</button>');
  expect(preview(90)).not.toContain('starts now');
  expect(preview(100)).toContain('Start 3 agents now');
});

it('shows a local reset in the preview and running lane without promising immediate starts', () => {
  const resetsAt = Date.UTC(2030, 2, 1, 14, 5);
  const hold = { label: 'Weekly', used: 87, threshold: 85, resetsAt, readAt: 0 };
  const usage = { tokens: [], startLimits: { fiveHourStartBelow: 80, weeklyStartBelow: 85 }, limits: [
    { id: 'codex' as const, name: 'Codex', state: 'ok' as const, windows: [
      { id: 'w', label: 'Weekly', minutes: 10080, remaining: 13, resetsAt, readAt: 0 }] }] };
  const preview = text(<PlanView plan={plan} repo={repo} sessions={[session]} host="codex" busy={false} usage={usage} now={1}
    onStart={() => {}} onAdd={() => {}} onClose={() => {}} />);
  const running = section({ batch: { ...batch, host: 'codex', issues: [card(1, { ...waiting, status: 'waiting', hold })] } });
  const when = new Date(resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  for (const page of [preview, running]) {
    expect(page).toContain(`Waiting for limit reset at ${when}`);
    expect(page).toContain('Weekly 87% used, above 85%');
    expect(page).not.toContain('starts now');
  }
  expect(preview).toContain('>Start batch</button>');
  expect(preview).toContain('already in work');
  expect(preview).toContain('waits for #1, #3, and #4');
});

it('shows a running batch in lanes with each issue\'s state and action', () => {
  const page = section({ batch }, [session]);
  for (const part of ['Batch · 1 of 5 merged · started 39 min ago', '>Stop batch</button>', '✓ merged · <a href="https://github.com/o/r/pull/31"',
    '● Claude is working', '#secret">Open agent</a>', '<span class="failing">✗ did not start: Workspace not trusted</span>', 'Run claude there once.',
    '>PR #32</a>', '>both name a.py</div>']) expect(page).toContain(part);
  expect(page).toMatch(/href="\/list\?row=[^"]*%23\d+#secret">Open agent/);
  expect(page.match(/>Start…<\/button>/g)).toHaveLength(1);
  expect(page.match(/class="card wait"/g)).toHaveLength(1);
});

it('keeps deferred jobs in history without suggesting they merged or offering to start them', () => {
  const page = section({ batch: { ...batch, finished: 5, issues: [card(3, { state: 'failed', status: 'done', deferred: 4 })] } });
  expect(page).toContain('0 of 1 merged');
  expect(page).toContain('Deferred for this batch');
  expect(page).not.toMatch(/✓|Start…|✗/);
});

it('folds a batch that is over, and shows a file that can not be read', () => {
  const stopped = section({ batch: { ...batch, stopped: 5 } });
  expect(stopped).toContain('<summary>Batch stopped · 1 of 5 merged · #3 and #2 did not start</summary>');
  expect(stopped).not.toContain('Stop batch');
  expect(section({ batch: { ...batch, issues: [batch.issues[0]], finished: 1 } })).toContain('✓ </span>Batch finished · 1 of 1 merged · 39 min ago');
  const partly = section({ batch: { ...batch, issues: [batch.issues[0], card(8, { state: 'closed' })], finished: 1 } });
  expect(partly).toContain('<summary>Batch finished · 1 of 2 merged');
  expect(section({ batchError: 'can\'t be read' })).toContain('can&#x27;t be read');
  expect(section({})).toBe('');
});

it('the repo screen shows checkboxes instead of Work while issues are picked', () => {
  const detail = (picking: boolean) => text(<RepoDetail repo={repo} actions={{} as RepoActions} status={{ now: 1, error: '' }} picking={picking} />);
  expect(detail(true).match(/type="checkbox"/g)).toHaveLength(5);
  expect(detail(true)).not.toMatch(/>(Work|Resume)<\/button>/);
  expect(detail(false)).not.toContain('type="checkbox"');
});

it('asks for a repo first when a batch starts from Home', () => {
  const page = text(<BatchRepos repos={[repo, { ...repo, folder: 'atlas', batch }, { ...repo, folder: 'empty', issues: [] }]} onPick={() => {}} onClose={() => {}} />);
  expect(page).toContain('5 open issues');
  expect(page).toContain('a batch is running');
  expect(page).not.toContain('empty');
});
