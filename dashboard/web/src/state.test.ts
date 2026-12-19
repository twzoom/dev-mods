import { describe, expect, it, vi } from 'vitest';
import { streamStates, subscribe, type State } from './state';

describe('streamStates', () => {
  it('reads snapshots split across network chunks', async () => {
    const sample = { sample: true, repos: [] };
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
  const initial: State = { sample: true, repos: [] };
  const next: State = { sample: true, repos: [{ folder: 'new', host: 'github.com', owner: 'example', name: 'new' }] };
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
