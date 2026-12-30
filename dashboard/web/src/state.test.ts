import { describe, expect, it, vi } from 'vitest';
import { answerAgent, merge, resolveBatch, replyTo, reviewMockups, search, setHomeView, startAgent, streamStates, subscribe, update, type Session, type State } from './state';

it('sends a confirmed deferral with the token and surfaces a stale preview refusal', async () => {
  const request = { id: 'original', defer: 3, affected: [3, 7] };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ message: 'The batch changed' }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  try {
    await expect(resolveBatch('secret', 'garden', request)).rejects.toThrow('The batch changed');
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/batch', { method: 'POST',
      headers: { 'X-Dashboard-Token': 'secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ folder: 'garden', ...request }) });
  } finally { vi.unstubAllGlobals(); }
});

describe('streamStates', () => {
  it('reads snapshots split across network chunks', async () => {
    const sample: State = { sample: true, repos: [], updated: 1, error: '', homeView: 'list' };
    const text = 'data: ' + JSON.stringify(sample) + '\n\n';
    const body = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(text.slice(0, 13)));
        controller.enqueue(encoder.encode(text.slice(13) + text));
        controller.close();
      },
    });
    const states: State[] = [];
    await streamStates(new Response(body), state => states.push(state));
    expect(states).toEqual([sample, sample]);
  });
});

it('authenticates the initial state and reconnecting event stream', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const initial: State = { sample: true, repos: [], updated: 1, error: '', homeView: 'list' };
  const next: State = { ...initial, repos: [{ folder: 'new', host: 'github.com', owner: 'example', name: 'new' }] };
  const event = (state: State) => new Response('data: ' + JSON.stringify(state) + '\n\n');
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(initial))
    .mockResolvedValueOnce(event(initial))
    .mockRejectedValueOnce(new Error('Disconnected'))
    .mockResolvedValueOnce(event(next));
  vi.stubGlobal('fetch', fetch);
  const states: State[] = [];
  const errors: string[] = [];
  try {
    const finished = subscribe(() => 'secret', controller.signal, state => {
      states.push(state);
      if (state === next || state.repos.length) controller.abort();
    }, error => errors.push(error));
    await vi.runAllTimersAsync();
    await finished;
    expect(states).toEqual([initial, initial, next]);
    expect(errors).toHaveLength(1);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/state', '/api/events', '/api/events', '/api/events',
    ]);
    for (const [, options] of fetch.mock.calls) {
      expect(options.headers).toEqual({ 'X-Dashboard-Token': 'secret' });
    }
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('retries until the first state loads', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const initial: State = { sample: true, repos: [], updated: 1, error: '', homeView: 'list' };
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('', { status: 500 }))
    .mockResolvedValueOnce(Response.json(initial)));
  const errors: string[] = [];
  try {
    const finished = subscribe(() => 'secret', controller.signal, () => controller.abort(), error => errors.push(error));
    await vi.runAllTimersAsync();
    await finished;
    expect(errors).toEqual(['Could not load repositories']);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('posts the home view', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }));
  vi.stubGlobal('fetch', fetch);
  try {
    await setHomeView('secret', 'solar');
    expect(fetch).toHaveBeenCalledWith('/api/home-view', {
      method: 'POST', body: '{"view":"solar"}',
      headers: { 'X-Dashboard-Token': 'secret', 'Content-Type': 'application/json' },
    });
    await expect(setHomeView('secret', 'list')).rejects.toThrow('Could not save');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('posts merge and search', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ merged: true, message: 'Merged #8' }))
    .mockResolvedValueOnce(Response.json({ message: '#8 is blocked: draft' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ issues: [] }))
    .mockResolvedValueOnce(new Response('', { status: 500 }));
  vi.stubGlobal('fetch', fetch);
  try {
    expect(await merge('secret', 'garden', 8, 'abc')).toEqual({ merged: true, message: 'Merged #8' });
    expect(fetch).toHaveBeenCalledWith('/api/merge', {
      method: 'POST', body: '{"folder":"garden","number":8,"head":"abc"}',
      headers: { 'X-Dashboard-Token': 'secret', 'Content-Type': 'application/json' },
    });
    await expect(merge('secret', 'garden', 8, 'abc')).rejects.toThrow('#8 is blocked: draft');
    expect(await search('secret', 'garden', 'season')).toEqual([]);
    await expect(search('secret', 'garden', 'season')).rejects.toThrow('Could not search issues');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('asks for an update of one tool and reports a refusal', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(new Response('{"message":"Update started"}', { status: 202 }))
    .mockResolvedValueOnce(new Response('{"message":"An update is already running"}', { status: 409 }));
  vi.stubGlobal('fetch', request);
  expect(await update('secret', 'codex')).toBe('Update started');
  await expect(update('secret')).rejects.toThrow('An update is already running');
  expect(request.mock.calls[0]).toEqual(['/api/update', expect.objectContaining({ method: 'POST', body: '{"tool":"codex"}' })]);
  vi.unstubAllGlobals();
});

it('a decision on older mockups is an answer, and any other refusal an error', async () => {
  const reply = (body: object) => vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status: 409 }));
  const review = { comment: 1, approve: true, text: '', host: 'claude' as const, id: 'a', at: 5 };
  reply({ message: 'Newer mockups were posted.', outdated: true });
  expect(await reviewMockups('t', 'atlas', 9, review)).toEqual({ message: 'Newer mockups were posted.', outdated: true });
  reply({ message: 'Agents are off' });
  await expect(reviewMockups('t', 'atlas', 9, review)).rejects.toThrow('Agents are off');
  vi.unstubAllGlobals();
});

it('sends an answer and a reply for the agent as the page shows it', async () => {
  const fetch = vi.fn(async () => Response.json({ message: 'Done' }));
  vi.stubGlobal('fetch', fetch);
  const session = { host: 'claude', id: 'a', at: 5, message: 'Private' } as Session;
  const ask = { id: 'q', at: 1, kind: 'permission', tool: 'Bash', text: 'ls' } as const;
  expect(await answerAgent('t', session, ask, { allow: false, reason: 'No' })).toBe('Done');
  expect(await replyTo('t', session, 'Go')).toBe('Done');
  expect((fetch.mock.calls as unknown as [string, { body: string }][]).map(([path, { body }]) => [path, JSON.parse(body)])).toEqual([
    ['/api/answer', { host: 'claude', id: 'a', ask: 'q', allow: false, reason: 'No' }], ['/api/reply', { host: 'claude', id: 'a', at: 5, text: 'Go' }]]);
  vi.unstubAllGlobals();
});

it('a refused start is an error', async () => {
  const reply = (status: number, body: object) => vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status }));
  const request = { folder: 'atlas', number: 9, action: 'work' as const, host: 'claude' as const };
  reply(409, { message: 'Already started' });
  await expect(startAgent('t', request)).rejects.toThrow('Already started');
  reply(200, { message: 'Started' });
  expect(await startAgent('t', request)).toEqual({ message: 'Started' });
  vi.unstubAllGlobals();
});

it('renews a phone\'s token before each connection and gives a silent one up', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const initial: State = { sample: true, repos: [], updated: 1, error: '', homeView: 'list' };
  let current = '';
  const tokens = ['first', 'second'];
  const used: string[] = [];
  const renew = vi.fn(async () => { const next = tokens.shift(); if (!next) throw new Error('This phone is no longer paired.'); current = next; });
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: { signal: AbortSignal; headers: Record<string, string> }) => {
    used.push(`${url} ${options.headers['X-Dashboard-Token']}`);
    if (url === '/api/state') return Response.json(initial);
    // It never sends anything, like a connection that the phone's network dropped.
    return new Response(new ReadableStream({ start: stream => options.signal.addEventListener('abort', () => stream.error(new Error('aborted'))) }));
  }));
  const errors: string[] = [];
  try {
    const finished = subscribe(() => current, controller.signal, () => {}, message => { errors.push(message); if (errors.length === 3) controller.abort(); },
      { renew, quiet: 60_000 });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(errors).toEqual([]);
    await vi.runAllTimersAsync();
    await finished;
    expect(used).toEqual(['/api/state first', '/api/events first', '/api/events second']);
    expect(errors).toEqual(['Disconnected from dashboard. Reconnecting…', 'Disconnected from dashboard. Reconnecting…', 'This phone is no longer paired.']);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('says that an untested merge was confirmed', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ merged: true, message: 'Merged #8' }));
  vi.stubGlobal('fetch', fetch);
  try {
    await merge('secret', 'garden', 8, 'abc', true);
    expect(fetch.mock.calls[0][1].body).toBe('{"folder":"garden","number":8,"head":"abc","untested":true}');
  } finally {
    vi.unstubAllGlobals();
  }
});
