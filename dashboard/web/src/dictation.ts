import { useSyncExternalStore } from 'react';
import { HEADER, MAX_SECONDS, RATE, VOICE } from '../../voice';
import { token } from './session';
import { transcribe } from './state';

/** Samples between -1 and 1 as a 16-bit mono WAV file. */
export function encodeWav(samples: Float32Array): Blob {
  const count = Math.min(samples.length, MAX_SECONDS * RATE);
  const view = new DataView(new ArrayBuffer(HEADER + count * 2));
  const text = (at: number, value: string) => { for (let index = 0; index < value.length; index++) view.setUint8(at + index, value.charCodeAt(index)); };
  text(0, 'RIFF');
  view.setUint32(4, view.byteLength - 8, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, count * 2, true);
  for (let index = 0; index < count; index++) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(HEADER + index * 2, Math.round(sample < 0 ? sample * 0x8000 : sample * 0x7fff), true);
  }
  return new Blob([view.buffer], { type: VOICE });
}

/** The channels of a recording as one. */
export function mix(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  return channels[0].map((_, index) => channels.reduce((sum, channel) => sum + channel[index], 0) / channels.length);
}

/** Puts dictated words into a text at the cursor, with a space where they would touch another word. `end` is where the cursor goes. */
export function insertAt(text: string, at: number, words: string) {
  const [before, after] = [text.slice(0, at), text.slice(at)];
  const added = `${before && !/\s$/.test(before) ? ' ' : ''}${words}${after && !/^[\s.,;:!?)]/.test(after) ? ' ' : ''}`;
  return { text: before + added + after, end: before.length + added.length };
}

/** Where dictated words go. Browsers put the cursor of a box nobody was in at either end, so it counts only once somebody was. */
export const cursorIn = (text: string, visited: boolean, cursor = text.length) => visited ? cursor : text.length;

/** Esc ends the dictation and nothing else. */
export function cancelOnEscape(event: Pick<KeyboardEvent, 'key' | 'isComposing' | 'preventDefault' | 'stopPropagation'>, cancel: () => void) {
  if (event.key !== 'Escape' || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  cancel();
}

export type Recording = {
  /** Resolves with the sound once it stopped, whoever stopped it. */
  done: Promise<Blob>; stop: () => void;
};
export type VoiceApi = {
  /** Asks for the microphone and starts. */
  record: () => Promise<Recording>;
  convert: (sound: Blob) => Promise<Blob>;
  transcribe: (wav: Blob, signal: AbortSignal) => Promise<string>;
};
/** What goes on for the text box `key`. `retry`: the recording is still here. */
export type Dictated = { key: string } & (
  | { phase: 'asking' | 'writing' }
  | { phase: 'recording'; since: number }
  | { phase: 'done'; text: string }
  | { phase: 'failed'; problem: string; retry: boolean });

/** Whether a dictation goes on or its recording is kept for another try, so that no other box can start one. */
export const holds = (state?: Dictated) => state !== undefined && (state.phase !== 'failed' || state.retry);

/**
 * The page's one dictation. It lives outside the components, so that it goes on while a row moves to another section. The words
 * wait here until the box takes them.
 */
export class Dictation {
  private state?: Dictated;
  private run?: AbortController;
  private recording?: Recording;
  private wav?: Blob;
  private readonly boxes = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly api: VoiceApi;
  constructor(api: VoiceApi) { this.api = api; }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  get = () => this.state;
  private set(state?: Dictated) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  async start(key: string) {
    if (holds(this.state)) return;
    this.cancel();
    const run = this.run = new AbortController();
    this.set({ key, phase: 'asking' });
    try {
      const recording = await this.api.record();
      // It was cancelled while the browser still asked.
      if (run.signal.aborted) { recording.stop(); recording.done.catch(() => {}); return; }
      this.recording = recording;
      this.set({ key, phase: 'recording', since: Date.now() });
      const limit = setTimeout(recording.stop, MAX_SECONDS * 1000);
      const sound = await recording.done.finally(() => clearTimeout(limit));
      if (run.signal.aborted) return;
      this.recording = undefined;
      this.set({ key, phase: 'writing' });
      const wav = await this.api.convert(sound);
      if (run.signal.aborted) return;
      this.wav = wav;
    } catch (error) {
      if (!run.signal.aborted) this.set({ key, phase: 'failed', problem: (error as Error).message, retry: false });
      return;
    }
    await this.write(key, run, this.wav);
  }

  private async write(key: string, run: AbortController, wav: Blob) {
    this.set({ key, phase: 'writing' });
    try {
      const text = await this.api.transcribe(wav, run.signal);
      if (run.signal.aborted) return;
      this.wav = undefined;
      this.set(text ? { key, phase: 'done', text } : { key, phase: 'failed', problem: 'No words were heard.', retry: false });
    } catch (error) {
      if (!run.signal.aborted) this.set({ key, phase: 'failed', problem: (error as Error).message, retry: true });
    }
  }

  /** Ends the recording and has it written down. */
  stop() { this.recording?.stop(); }

  async retry() {
    if (this.state?.phase !== 'failed' || !this.wav) return;
    await this.write(this.state.key, this.run = new AbortController(), this.wav);
  }

  /** Ends whatever goes on and forgets it. */
  cancel() {
    this.run?.abort();
    this.recording?.stop();
    this.recording = undefined;
    this.wav = undefined;
    if (this.state) this.set();
  }

  /** The words for this box, once. */
  take(key: string): string | undefined {
    if (this.state?.key !== key || this.state.phase !== 'done') return;
    const { text } = this.state;
    this.set();
    return text;
  }

  /** A box shows this key until the answer is called. One that is gone for good takes its dictation with it. */
  attach(key: string) {
    this.boxes.set(key, (this.boxes.get(key) ?? 0) + 1);
    return () => {
      this.boxes.set(key, this.boxes.get(key)! - 1);
      // A row that moves shows its box again at once.
      setTimeout(() => {
        if (this.boxes.get(key)) return;
        this.boxes.delete(key);
        if (this.state?.key === key) this.cancel();
      });
    };
  }
}

/** Browsers offer the microphone on HTTPS and localhost only. */
export const canRecord = () => typeof MediaRecorder !== 'undefined' && typeof OfflineAudioContext !== 'undefined'
  && Boolean(navigator.mediaDevices?.getUserMedia);

const refusals: Record<string, string> = {
  NotAllowedError: 'The browser does not allow the microphone here. Allow it for this page and try again.',
  NotFoundError: 'No microphone was found.',
  NotReadableError: 'The microphone could not be opened. Another program may be using it.',
};

async function record(): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    .catch((error: Error) => { throw new Error(refusals[error.name] ?? `The microphone could not be opened: ${error.message}`); });
  const release = () => { for (const track of stream.getTracks()) track.stop(); };
  try {
    const recorder = new MediaRecorder(stream);
    const parts: Blob[] = [];
    const done = new Promise<Blob>((resolve, reject) => {
      recorder.ondataavailable = ({ data }) => { if (data.size) parts.push(data); };
      // It also stops by itself when the microphone is gone. What it has is kept.
      recorder.onstop = () => { release(); resolve(new Blob(parts, { type: recorder.mimeType })); };
      recorder.onerror = () => { release(); reject(new Error('The recording failed.')); };
    });
    recorder.start();
    return { done, stop: () => { if (recorder.state !== 'inactive') recorder.stop(); } };
  } catch (error) { release(); throw error; }
}

/** The browser decodes what it recorded and brings it to the rate of the context. */
async function convert(sound: Blob): Promise<Blob> {
  const nothing = new Error('Nothing was recorded.');
  if (!sound.size) throw nothing;
  const heard = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(await sound.arrayBuffer())
    .catch(() => { throw new Error('The browser could not read its recording.'); });
  if (!heard.length) throw nothing;
  return encodeWav(mix(Array.from({ length: heard.numberOfChannels }, (_, index) => heard.getChannelData(index))));
}

export const dictation = new Dictation({ record, convert, transcribe: (wav, signal) => transcribe(token(), wav, signal) });

export const useDictation = () => useSyncExternalStore(dictation.subscribe, dictation.get, dictation.get);

/** Whether words are on their way to a box, so that sending it now would lose them. */
export function useDictating(key: string) {
  const state = useDictation();
  return state?.key === key && state.phase !== 'failed';
}
