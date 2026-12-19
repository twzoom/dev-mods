import { describe, expect, it, vi } from 'vitest';
import { setHomeView, streamStates, subscribe, type State } from './state';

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
    const finished = subscribe('secret', controller.signal, state => {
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
    const finished = subscribe('secret', controller.signal, () => controller.abort(), error => errors.push(error));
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
