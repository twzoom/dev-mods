import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Agents, ago } from './Agents';
import type { Session } from './state';

const session = (id: string, group: Session['group'], more: Partial<Session> = {}): Session => ({
  host: 'claude', id, group, state: 'working', last: 'working', at: 0, repo: 'atlas', limited: false, ...more,
});
const render = (sessions: Session[]) => renderToStaticMarkup(<Agents sessions={sessions} status={{ now: 120000, error: '' }} act={async () => ''} />);

it('shows the groups in order with their rows', () => {
  const page = render([
    session('d', 'completed', { repo: undefined, folder: 'notes' }),
    session('c', 'working', { issue: 15, worktree: '15', branch: 'issue/15-tiles' }),
    session('b', 'review', { host: 'codex', limited: true }),
    session('a', 'needs-input', { notification: 'permission_prompt', last: 'waiting' }),
  ]);
  const titles = ['Needs input · 1', 'Working · 1', 'Inactive · 1', 'Completed · 1'];
  const places = titles.map(title => page.indexOf(`>${title}</h2>`));
  expect(places).toEqual([...places].sort((a, b) => a - b));
  expect(places[0]).toBeGreaterThan(0);
  expect(page).toContain('Waiting for permission');
  expect(page).toContain('atlas · #15');
  expect(page).toContain('issue/15-tiles · worktree 15 · working · 2 min ago');
  expect(page).toContain('not a discovered repository');
  expect(page.match(/Codex reports only start and stop/g)).toHaveLength(1);
});

it('distinguishes handoffs and ended sessions from completed issue work', () => {
  const page = render([
    session('a', 'completed', { host: 'codex', issue: 7, state: 'ended', last: 'moved to a terminal' }),
    session('b', 'completed', { state: 'ended', last: 'ended' }),
  ]);
  expect(page).toContain('Completed · 2');
  expect(page).toContain('Moved to terminal');
  expect(page).toContain('Session ended');
  expect(page).not.toContain('>Done<');
});

it('names each kind of waiting and leaves out empty groups', () => {
  const page = render([
    session('a', 'needs-input', { notification: 'elicitation_dialog' }),
    session('b', 'needs-input', { notification: 'idle_prompt' }),
  ]);
  expect(page).toContain('Asking a question');
  expect(page).toContain('Waiting for you');
  expect(page).not.toContain('Ready for review');
});

it('has an empty state and short ages', () => {
  expect(render([])).toContain('agent-events plugin');
  expect([ago(0, 5000), ago(0, 7200000), ago(0, 3 * 86400000)]).toEqual(['5 s ago', '2 h ago', '3 d ago']);
});

it('offers only the actions of each session', () => {
  const buttons = (more: Partial<Session>) => [...render([session('a', 'working', more)])
    .matchAll(/<button[^>]*?(?:title="([^"]*)")?>([^<]*)<\/button>/g)].map(([, title, text]) => [text, title]);
  expect(buttons({})).toEqual([]);
  expect(buttons({ actions: ['terminal', 'stop', 'transcript'] }))
    .toEqual([['Open terminal', undefined], ['Stop', undefined], ['Open transcript folder', undefined]]);
  expect(buttons({ host: 'codex', actions: ['terminal', 'stop'] })[0][1]).toContain('without interrupting');
  expect(buttons({ host: 'codex', actions: ['terminal'] })[0][1]).toBeUndefined();
  expect(buttons({ host: 'codex', limited: true, actions: ['dismiss'] })).toEqual([['Dismiss', expect.stringContaining('does not stop Codex')]]);
});

it('names each phase in its group and color', () => {
  const rows: [Session['phase'], Session['group'], string, string][] = [
    ['plan-review', 'working', 'running', 'Plan review'], ['code-review', 'working', 'running', 'Code review'],
    ['fixing-ci', 'working', 'running', 'Fixing CI'],
    ['mockups', 'needs-input', 'asking', 'Mockup review'], ['pr-open', 'review', 'muted', 'PR open'],
    ['done', 'completed', 'muted', 'Done'], ['idle', 'review', 'muted', 'Idle'],
    ['unknown', 'review', 'muted', 'Activity unknown'],
  ];
  for (const [phase, group, color, text] of rows) {
    expect(render([session('a', group, { phase })])).toContain(`<span class="details ${color}">${text}</span>`);
  }
  for (const [merged, text] of [[true, 'PR #7 merged'], [false, 'PR #7 closed']] as const) {
    expect(render([session('a', 'completed', { phase: 'pr-closed', closedPr: { number: 7, merged, branch: 'issue/3-x' } })]))
      .toContain(`<span class="details muted">${text}</span>`);
  }
});

it('a PR open agent offers Merge for its pull request', () => {
  const pr = (merge: { state: 'ready' | 'blocked'; reasons: string[] }) => ({ number: 4, title: 'Change', branch: 'issue/4-x', base: 'main',
    url: 'https://example.test/pull/4', head: 'abc', author: 'me', review: '', checks: 'pass' as const, isDraft: false, conflicts: false,
    behind: false, mergeState: 'CLEAN', closes: [], labels: ['merge:auto'], merge });
  const page = (state: ReturnType<typeof pr>, rows: Session[]) => renderToStaticMarkup(<Agents sessions={rows}
    status={{ now: 120000, error: '' }} act={async () => ''} merge={async () => ({ merged: true, message: '' })}
    repos={[{ folder: 'atlas', prs: [state] } as never]} />);
  const open = session('a', 'review', { phase: 'pr-open', issue: 3, pr: 4 });
  const ready = page(pr({ state: 'ready', reasons: [] }), [open]);
  expect(ready).toContain('>Merge</button>');
  expect(ready).not.toContain('disabled');
  const blocked = page(pr({ state: 'blocked', reasons: ['checks failing'] }), [open]);
  expect(blocked).toContain('disabled=""');
  expect(blocked).toContain('PR #4 · can&#x27;t merge yet: checks failing');
  // Other phases, and a pull request that is not listed, have none.
  expect(page(pr({ state: 'ready', reasons: [] }), [session('b', 'review', { phase: 'idle', pr: 4 })])).not.toContain('>Merge</button>');
  expect(page(pr({ state: 'ready', reasons: [] }), [{ ...open, pr: 5 }])).not.toContain('>Merge</button>');
});
