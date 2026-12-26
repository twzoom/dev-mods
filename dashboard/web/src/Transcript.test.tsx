import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { followTranscript, type Session, type State, type TranscriptEntry, type TranscriptPart } from './state';
import { added, talkOf } from './talk';
import { Talk } from './Transcript';

const entry = (key: string, text = key): TranscriptEntry => ({ key, kind: 'agent', text });
const call = (key: string, id: string): TranscriptEntry => ({ key, at: 1000, kind: 'call', call: id, tool: 'Bash', about: 'just test', text: 'just test\nmore' });

it('adds what arrives, and begins again when the server does', () => {
  let shown = added(undefined, { reset: true, earlier: true, entries: [entry('1'), entry('2')] });
  expect(shown).toEqual({ entries: [entry('1'), entry('2')], earlier: true });
  shown = added(shown, { entries: [entry('3')] }, 2);
  expect(shown).toEqual({ entries: [entry('2'), entry('3')], earlier: true });
  // A file that can't be read leaves what was read, and the next part begins again.
  const lost = added(shown, { reset: true, entries: [], problem: 'gone' });
  expect(lost).toEqual({ ...shown, problem: 'gone' });
  expect(added(lost, { reset: true, entries: [entry('9')] })).toEqual({ entries: [entry('9')], earlier: false });
});

it('shows a result at its call', () => {
  const lines = talkOf([{ key: '0', kind: 'result', call: 'before', failed: false, text: 'x' }, call('1', 'a'), call('2', 'b'), { key: '3', kind: 'result', call: 'a', failed: true, text: 'broke' }]);
  expect(lines.map(line => line.key)).toEqual(['1', '2']);
  expect(lines[0]).toMatchObject({ result: { failed: true, text: 'broke' } });
  const page = (now?: number) => renderToStaticMarkup(<Talk lines={lines} host="claude" now={now} />).replaceAll('<!-- -->', '');
  expect(page(13_000)).toMatch(/✗.*failed.*● 12 s/);
  // One that Stop cut off does not run beside the work that followed.
  const resumed = talkOf([call('1', 'a'), { key: '2', kind: 'owner', text: 'Go on' }, call('3', 'b')]);
  expect(renderToStaticMarkup(<Talk lines={resumed} host="claude" now={13_000} />).match(/●/g)).toHaveLength(1);
  // Nothing runs once the agent stopped.
  expect(page()).not.toContain('●');
  // A closed call holds no text.
  expect(page()).not.toContain('broke');
});

it('escapes what an agent says', () => {
  const page = renderToStaticMarkup(<Talk lines={talkOf([entry('1', '<img src=x onerror=alert(1)>')])} host="codex" />);
  expect(page).toContain('&lt;img src=x');
  expect(page).not.toContain('<img');
});

const session: Session = { host: 'claude', id: 'a', state: 'working', group: 'working', last: 'working', at: 0, repo: 'atlas', issue: 12, branch: 'issue/12-map-export', limited: false, actions: ['terminal', 'stop', 'transcript'] };
const state: State = { sample: true, repos: [{ folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' }], updated: 1000, error: '', homeView: 'list', sessions: [session] };
const render = (more: Partial<Session> = {}, at: Partial<Parameters<typeof Dashboard>[0]> = {}) => renderToStaticMarkup(<Dashboard state={{ ...state, sessions: [{ ...session, ...more }] }}
  route="transcript" agent={{ host: 'claude', id: 'a' }} error="" now={60_000} hash="#secret" {...at} />).replaceAll('<!-- -->', '');

it('names the agent and leads to its row', () => {
  const page = render();
  for (const text of ['<h1>Map export</h1>', 'atlas #12', 'href="/agents?row=atlas%2312#secret"', '>live<', '>Open terminal</button>', '>Stop…</button>']) expect(page).toContain(text);
  expect(render({ group: 'review', state: 'finished' })).toContain('turn ended 1 min ago');
  const phone = render({}, { narrow: true });
  expect(phone).not.toContain('Open terminal');
  expect(phone).not.toContain('class="sidebar"');
  expect(phone).toContain('aria-label="Back"');
  expect(phone).toMatch(/<footer.*Stop…/);
  expect(render({ group: 'review', state: 'finished' }, { narrow: true })).toMatch(/<footer.*Open row/);
  expect(render({}, { agent: { host: 'codex', id: 'a' } })).toContain('no longer lists this session');
});

const stream = (...parts: string[]) => new Response(new ReadableStream({ start(controller) { for (const part of parts) controller.enqueue(new TextEncoder().encode(part)); controller.close(); } }));

it('follows with the token, connects again with what is in view and says why it can not', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValueOnce(stream(': still here\n\n', 'data: {"reset":true,"entries":[]}\n\n')).mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValue(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const controller = new AbortController();
  const parts: TranscriptPart[] = [], errors: string[] = [];
  let count = 100;
  try {
    const done = followTranscript(() => 'secret', { host: 'codex', id: 'a&b' }, () => count, controller.signal, part => { parts.push(part); count = 150; }, error => errors.push(error));
    await vi.advanceTimersByTimeAsync(3200);
    controller.abort();
    await vi.advanceTimersByTimeAsync(1600);
    await done;
    expect(parts).toEqual([{ reset: true, entries: [] }]);
    expect(fetch.mock.calls.slice(0, 2).map(([address]) => address)).toEqual(['/api/transcript?host=codex&id=a%26b&count=100', '/api/transcript?host=codex&id=a%26b&count=150']);
    expect(fetch.mock.calls[0][1].headers).toEqual({ 'X-Dashboard-Token': 'secret' });
    expect(errors).toEqual(['This session has no transcript to show.', 'Could not open the transcript']);
  } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
});
