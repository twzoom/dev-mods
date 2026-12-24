import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HEADER, MAX_BYTES, MAX_SECONDS, RATE } from '../../voice';
import { cancelOnEscape, cursorIn, Dictation, encodeWav, holds, insertAt, mix, type Recording, type VoiceApi } from './dictation';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('writes 16 kHz mono WAV', async () => {
  const wav = encodeWav(new Float32Array([0, 1, -1, 0.5, 7]));
  const view = new DataView(await wav.arrayBuffer());
  const text = (at: number, length: number) => String.fromCharCode(...new Uint8Array(view.buffer, at, length));
  expect([wav.type, text(0, 4), text(8, 8), text(36, 4)]).toEqual(['audio/wav', 'RIFF', 'WAVEfmt ', 'data']);
  expect([view.getUint32(4, true), view.getUint16(20, true), view.getUint16(22, true), view.getUint32(24, true), view.getUint32(28, true),
    view.getUint16(32, true), view.getUint16(34, true), view.getUint32(40, true)]).toEqual([46, 1, 1, RATE, RATE * 2, 2, 16, 10]);
  expect([0, 1, 2, 3, 4].map(index => view.getInt16(HEADER + index * 2, true))).toEqual([0, 32767, -32768, 16384, 32767]);
  // A recorder that ran on a little stays below what the server takes.
  const long = encodeWav(new Float32Array((MAX_SECONDS + 2) * RATE));
  expect(long.size).toBe(HEADER + MAX_SECONDS * RATE * 2);
  expect(long.size).toBeLessThan(MAX_BYTES);
});

it('mixes channels into one', () => {
  expect([...mix([new Float32Array([1, 0]), new Float32Array([0, -1])])]).toEqual([0.5, -0.5]);
});

it('inserts words at the cursor with the spaces they need', () => {
  expect(insertAt('', 0, 'One.')).toEqual({ text: 'One.', end: 4 });
  expect(insertAt('Now', 3, 'one')).toEqual({ text: 'Now one', end: 7 });
  expect(insertAt('Now\n', 4, 'one')).toEqual({ text: 'Now\none', end: 7 });
  expect(insertAt('ab', 1, 'x')).toEqual({ text: 'a x b', end: 4 });
  expect(insertAt('Fix , please', 4, 'it')).toEqual({ text: 'Fix it, please', end: 6 });
});

it('uses the cursor only of a box somebody was in', () => {
  expect([cursorIn('text', true, 1), cursorIn('text', false, 0), cursorIn('text', true)]).toEqual([1, 4, 4]);
});

it('Esc cancels the dictation and reaches nothing else', () => {
  const press = (key: string, isComposing = false) => {
    const event = { key, isComposing, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    const cancel = vi.fn();
    cancelOnEscape(event, cancel);
    return [cancel, event.preventDefault, event.stopPropagation].map(call => call.mock.calls.length);
  };
  expect([press('Escape'), press('a'), press('Escape', true)]).toEqual([[1, 1, 1], [0, 0, 0], [0, 0, 0]]);
});

function fake(change: Partial<VoiceApi> = {}) {
  let finish!: (sound: Blob) => void;
  const stop = vi.fn(() => finish(new Blob(['sound'])));
  const recording: Recording = { done: new Promise(resolve => { finish = resolve; }), stop };
  const api = { record: vi.fn(async () => recording), convert: vi.fn(async () => new Blob(['wav'])),
    transcribe: vi.fn<VoiceApi['transcribe']>(async () => 'Hello there.'), ...change };
  return { api, stop, dictation: new Dictation(api) };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

it('records, writes down and hands the words over once', async () => {
  const { dictation, api } = fake();
  const phases: (string | undefined)[] = [];
  dictation.subscribe(() => phases.push(dictation.get()?.phase));
  void dictation.start('a');
  await settle();
  void dictation.start('b');
  expect(dictation.get()).toMatchObject({ key: 'a', phase: 'recording' });
  dictation.stop();
  await settle();
  expect([dictation.take('b'), dictation.take('a'), dictation.take('a')]).toEqual([undefined, 'Hello there.', undefined]);
  expect([...new Set(phases)]).toEqual(['asking', 'recording', 'writing', 'done', undefined]);
  expect(api.record).toHaveBeenCalledOnce();
});

it('stops after five minutes', async () => {
  const { dictation, stop } = fake();
  void dictation.start('a');
  await vi.advanceTimersByTimeAsync(MAX_SECONDS * 1000 - 1);
  expect(stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(dictation.get()).toMatchObject({ phase: 'done' });
});

it('a cancel sends nothing, also while the browser asks', async () => {
  const { dictation, api, stop } = fake();
  void dictation.start('a');
  dictation.cancel();
  await settle();
  expect([stop.mock.calls.length, dictation.get()]).toEqual([1, undefined]);
  const later = fake();
  void later.dictation.start('a');
  await settle();
  later.dictation.cancel();
  await settle();
  expect([later.stop.mock.calls.length, later.dictation.get()]).toEqual([1, undefined]);
  for (const { convert, transcribe } of [api, later.api]) {
    expect(convert).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
  }
});

it('a cancel while it is written down ends the request', async () => {
  const signals: AbortSignal[] = [];
  const { dictation } = fake({ transcribe: (_wav, signal) => { signals.push(signal); return new Promise(() => {}); } });
  void dictation.start('a');
  await settle();
  dictation.stop();
  await settle();
  expect(dictation.get()).toMatchObject({ phase: 'writing' });
  dictation.cancel();
  expect([signals[0].aborted, dictation.get()]).toEqual([true, undefined]);
});

it('keeps the recording for another try', async () => {
  const transcribe = vi.fn<VoiceApi['transcribe']>().mockRejectedValueOnce(new Error('Busy')).mockResolvedValueOnce('Hi.');
  const { dictation, api } = fake({ transcribe });
  void dictation.start('a');
  await settle();
  dictation.stop();
  await settle();
  expect(dictation.get()).toEqual({ key: 'a', phase: 'failed', problem: 'Busy', retry: true });
  // Another box must not throw the recording away.
  expect(holds(dictation.get())).toBe(true);
  await dictation.start('b');
  expect([dictation.get()?.key, vi.mocked(api.record).mock.calls.length]).toEqual(['a', 1]);
  void dictation.retry();
  await settle();
  expect([dictation.take('a'), vi.mocked(api.convert).mock.calls.length, transcribe.mock.calls[0][0] === transcribe.mock.calls[1][0]]).toEqual(['Hi.', 1, true]);
});

it('says what went wrong before there was a recording', async () => {
  const refused = fake({ record: () => Promise.reject(new Error('Not allowed')) });
  await refused.dictation.start('a');
  expect(refused.dictation.get()).toEqual({ key: 'a', phase: 'failed', problem: 'Not allowed', retry: false });
  const silent = fake({ transcribe: async () => '' });
  void silent.dictation.start('a');
  await settle();
  silent.dictation.stop();
  await settle();
  expect(silent.dictation.get()).toMatchObject({ problem: 'No words were heard.', retry: false });
});

it('goes on when the box moves and ends when it is gone', async () => {
  const { dictation, stop } = fake();
  const leave = dictation.attach('a');
  void dictation.start('a');
  await settle();
  leave();
  const gone = dictation.attach('a');
  await settle();
  expect(dictation.get()).toMatchObject({ phase: 'recording' });
  gone();
  await settle();
  expect([stop.mock.calls.length, dictation.get()]).toEqual([1, undefined]);
});
