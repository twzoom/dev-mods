import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { expected, holdsWork } from './restart';
import type { State, ToolsState, VoiceState } from './state';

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
  for (const text of ['<h1>Update</h1>', '2 CLIs · 1 failed · next daily run in 2 h', 'Agent CLIs', 'Update all',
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

it('says what dictation still needs, for the machine the dashboard runs on', () => {
  const voice = (next: VoiceState, mic = true) => renderToStaticMarkup(<Dashboard state={{ ...state, voice: next }} route="tools" error="" now={1000} mic={mic} />);
  const none: VoiceState = { ready: false, platform: 'win32', whisper: 'unset', model: 'unset' };
  const windows = voice(none);
  for (const text of ['<h2>Dictation</h2>', 'Not on PATH and not in the settings', 'Not set', 'whisper-bin-x64.zip', 'voice.whisper',
    'voice.model', 'ggml-base.en.bin']) expect(windows).toContain(text);
  expect(windows).not.toContain('brew');
  expect(voice({ ...none, platform: 'darwin' })).toContain('brew install whisper.cpp');
  const model = voice({ ...none, whisper: 'found', model: 'missing', name: 'small.bin' });
  for (const text of ['✓ Found', 'small.bin', '✗ The file in the settings is not there']) expect(model).toContain(text);
  expect(model).not.toContain('whisper-bin-x64.zip');
  const ready = voice({ ...none, ready: true, whisper: 'found', model: 'found', name: 'small.bin' });
  expect(ready).toContain('Text boxes have a Dictate button');
  expect(ready).not.toContain('settings.json');
  expect(voice({ ...none, ready: true, whisper: 'found', model: 'found' }, false)).toContain('this browser offers no microphone here');
  // The setting wins over PATH, so an install alone would not help.
  const wrong = voice({ ...none, platform: 'darwin', whisper: 'missing' });
  expect(wrong).toContain('Correct <code>voice.whisper</code>');
  expect(wrong).not.toContain('brew');
  expect(voice({ ...none, error: 'Invalid settings.json key: voice' })).toContain('Invalid settings.json key: voice');
  expect(render(tools)).not.toContain('Dictation');
});

it('shows the dashboard itself and each step of Update all', () => {
  const own = { last: { ...run, tool: 'dev-mods' as const, ok: true, before: 'aaaaaaa', after: 'bbbbbbb' } };
  const idle = render({ ...tools, own });
  for (const text of ['<h2>Dashboard</h2>', 'Updated aaaaaaa → bbbbbbb', 'pulls dev-mods']) expect(idle).toContain(text);
  expect(render(tools)).not.toContain('<h2>Dashboard</h2>');
  expect(render({ ...tools, own: { last: { ...own.last, ok: false, error: 'git pull: no' } } })).toContain('✗ Failed 0s ago: git pull: no');
  for (const [step, text] of [['pull', 'Pulling dev-mods…'], ['plugins', 'Updating the plugins…'], ['build', 'Building the dashboard…']] as const) {
    expect(render({ ...tools, own, running: { pending: [], step } })).toContain(text);
  }
  const waiting = render({ ...tools, own, restart: { since: 1000, waits: 'Merge ready in atlas' } });
  expect(waiting).toContain('The dashboard restarts after Merge ready in atlas');
  expect(buttons(waiting).every(([, disabled]) => disabled)).toBe(true);
  expect(render({ ...tools, own, restart: { since: 1000 } })).toContain('Restarting the dashboard…');
});

it('a lost connection is no error during a restart, and a reload keeps what is being typed', () => {
  expect([expected(undefined, 0), expected({ since: 0 }, 1000), expected({ since: 0 }, 180_000), expected({ since: 0, waits: 'x' }, 1000)])
    .toEqual([false, true, false, false]);
  const page = (found: boolean, values: string[]) => ({ querySelector: () => found ? {} : null,
    querySelectorAll: () => values.map(value => ({ value })) }) as unknown as Document;
  expect([page(false, []), page(false, [' ']), page(false, ['word']), page(true, [])].map(holdsWork)).toEqual([false, false, true, true]);
});
