import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import type { State, ToolsState } from './state';

const run = { v: 1 as const, at: 1000, trigger: 'daily' as const };
const failure = { ...run, tool: 'codex' as const, ok: false, error: 'offline' };
const tools: ToolsState = { nextRun: 7_201_000, rows: [
  { id: 'claude', name: 'Claude Code', state: 'on', version: '2.0.0', install: 'native',
    last: { ...run, tool: 'claude', ok: true, before: '1.0.0', after: '2.0.0' }, plugins: { state: 'match' } },
  { id: 'codex', name: 'Codex CLI', state: 'on', version: '1.0.0', install: 'winget', last: failure, failure,
    plugins: { state: 'differs', detail: 'py-flow 1, main has 2' } },
  { id: 'antigravity', name: 'Antigravity CLI', state: 'missing', plugins: { state: 'unknown' } },
] };
const state: State = { sample: true, repos: [], updated: 1000, error: '', homeView: 'list', tools };
const render = (next: ToolsState) =>
  renderToStaticMarkup(<Dashboard state={{ ...state, tools: next }} route="tools" error="" now={1000} />);
const buttons = (page: string) => [...page.matchAll(/<button[^>]*aria-label="Update ([^"]+)"[^>]*>/g)]
  .map(match => [match[1], match[0].includes('disabled')]);

it('shows the section, each row and its button', () => {
  const page = render(tools);
  for (const text of ['<h1>Tools</h1>', '2 CLIs · 1 failed · next daily run in 2 h', 'Agent CLIs', 'Update all',
    'Updated 1.0.0 → 2.0.0', 'Plugins match main', 'Failed 0s ago: offline', 'Plugins differ: py-flow 1, main has 2',
    'WinGet', 'not found', 'Not installed']) expect(page).toContain(text);
  expect(buttons(page)).toEqual([['Claude Code', false], ['Codex CLI', false], ['Antigravity CLI', true]]);
});

it('shows a running update, a skip, a turned-off CLI and the first read', () => {
  const busy = render({ ...tools, running: { current: 'claude', pending: ['codex'] } });
  for (const text of ['Updating Claude Code…', 'Updating…', 'Waiting']) expect(busy).toContain(text);
  expect(buttons(busy).every(([, disabled]) => disabled)).toBe(true);
  const skipped = render({ rows: [
    { ...tools.rows[0], last: { ...run, tool: 'claude', ok: false, skipped: 'a session is working' }, retryAt: 2_881_000 },
    { ...tools.rows[1], state: 'off' },
  ] });
  expect(skipped).toContain('Skipped: a session is working. Retries in 48 min.');
  expect(skipped).toContain('Turned off in settings');
  expect(render({ rows: [] })).toContain('Reading the installed CLIs…');
});
