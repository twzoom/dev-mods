import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { countdown } from './Usage';
import type { State, UsageState } from './state';

const HOUR = 3600_000;
const usage: UsageState = {
  limits: [
    { id: 'claude', name: 'Claude Code', state: 'ok', windows: [
      { id: 'a', label: '5-hour', minutes: 300, remaining: 100, resetsAt: 0, readAt: 0, resetSinceReading: true },
      { id: 'b', label: 'Weekly', minutes: 10080, remaining: 100, resetsAt: 0, readAt: 0, resetSinceReading: true },
    ] },
    { id: 'codex', name: 'Codex CLI', state: 'error', message: 'offline', windows: [
      { id: 'c', label: '5-hour', minutes: 300, remaining: 64, resetsAt: 2.5 * HOUR, readAt: 0 },
      { id: 'd', label: 'Weekly', minutes: 10080, remaining: 12, resetsAt: 50 * HOUR, readAt: 0 },
    ] },
    { id: 'antigravity', name: 'Antigravity CLI', state: 'missing', windows: [] },
  ],
  tokensAt: 1,
  tokens: [{ folder: 'atlas', error: 'no uv', issues: [
    { issue: '12', claude: { input: 12_300_000, output: 400_000 } },
    { issue: '?', codex: { input: 2000, output: 1000 } },
  ] }],
};
const state: State = { sample: true, repos: [], updated: 0, error: '', homeView: 'list', usage };
const render = (next: UsageState) =>
  renderToStaticMarkup(<Dashboard state={{ ...state, usage: next }} route="usage" error="" now={0} />);

it('shows what is left, when it resets and the tokens per issue', () => {
  const page = render(usage);
  for (const text of ['3 tools · lowest: Codex CLI Weekly 12% left', '<strong>64%</strong> left', 'resets in 2h 30m · ',
    'resets in 2d 2h · ', 'offline', 'Not installed', 'Tokens per issue, last 7 days', 'atlas', 'no uv', '#12',
    '12.3M in · 400k out', 'No issue', '2k in · 1k out']) expect(page).toContain(text);
  expect([...page.matchAll(/read 0m ago/g)]).toHaveLength(2);
  // Only the reset weekly window says when it reset.
  expect([...page.matchAll(/>reset /g)]).toHaveLength(1);
});

it('shows a kept reading with its age and error, and a window that was not reported', () => {
  const [, codex] = usage.limits;
  const page = render({ ...usage, limits: [{ ...codex, unknown: ['Monthly'], windows: codex.windows.map(item => ({ ...item, readAt: -2 * 60_000 })) }] });
  for (const text of ['<strong>12%</strong> left', 'read 2m ago', 'offline', 'Monthly', 'unknown', 'Not reported']) expect(page).toContain(text);
});

it('says so while it has no numbers', () => {
  const page = render({ limits: [], tokens: [] });
  for (const text of ['Reading the limits…', 'Counting tokens…']) expect(page).toContain(text);
  const idle = render({ tokens: [], tokensAt: 1, limits: [
    { id: 'claude', name: 'Claude Code', state: 'none', windows: [] },
    { id: 'codex', name: 'Codex CLI', state: 'off', windows: [] },
  ] });
  for (const text of ['No limits reported', 'Turned off in settings', 'No sessions in the last 7 days']) {
    expect(idle).toContain(text);
  }
});

it('counts down in days and hours, or hours and minutes', () => {
  expect([countdown(30_000, false), countdown(2.5 * HOUR, false), countdown(5 * HOUR, true), countdown(30 * HOUR, false)])
    .toEqual(['1m', '2h 30m', '0d 5h', '1d 6h']);
});
