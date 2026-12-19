import { describe, expect, it } from 'vitest';
import { streamStates, type State } from './state';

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

