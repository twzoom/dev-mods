/** Dictation: runs whisper.cpp's `whisper-cli` on a recording from the page. Nothing leaves this machine and nothing is kept. */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { commandLine, findExecutable, liveSystem, type System } from './agents.ts';
import { Refused } from './git.ts';
import type { Settings } from './settings.ts';
import { HEADER, MAX_BYTES, RATE } from '../voice.ts';
import type { VoiceState } from '../types.ts';

/** The upload is no recording that the page makes. */
export class NoRecording extends Error {}
export class TooLong extends Error {}
/** whisper-cli did not do it. The message is for the page and holds nothing of what was said. */
export class Untold extends Error {}

export type VoiceRequests = {
  /** `signal` ends it when the page no longer waits. */
  transcribe: (body: AsyncIterable<Buffer>, signal: AbortSignal) => Promise<{ text: string }>;
};

/** A refused upload is read on so that the page gets the answer, but not for ever. */
const BOUND = 4 * MAX_BYTES;

/** Takes only what the page makes, so that no other audio format reaches whisper-cli's parsers. */
export async function readRecording(body: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > BOUND) break;
    if (size <= MAX_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BYTES) throw new TooLong('The recording is too long');
  const wav = Buffer.concat(chunks);
  const fits = wav.length > HEADER && wav.toString('latin1', 0, 4) === 'RIFF' && wav.toString('latin1', 8, 16) === 'WAVEfmt '
    && wav.readUInt32LE(16) === 16 && wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1 && wav.readUInt32LE(24) === RATE
    && wav.readUInt16LE(34) === 16 && wav.toString('latin1', 36, 40) === 'data' && wav.readUInt32LE(40) === wav.length - HEADER;
  if (!fits) throw new NoRecording('That is no recording');
  return wav;
}

const isFile = (path: string) => stat(path).then(found => found.isFile(), () => false);

/** The words on one line. Whisper starts a segment wherever it likes and has a mark for silence. */
export const wordsOf = (output: string) => output.replaceAll('[BLANK_AUDIO]', ' ').replace(/\s+/g, ' ').trim();

export class Voice implements VoiceRequests {
  private readonly folder: string;
  private readonly settings: () => Promise<Settings['voice']>;
  private readonly system: System;
  private readonly timeout: number;
  private readonly swept: Promise<unknown>;
  private running?: AbortController;

  constructor(directory: string, settings: () => Promise<Settings['voice']>,
    { system = liveSystem(), timeout = 10 * 60_000 }: { system?: System; timeout?: number } = {}) {
    this.folder = join(directory, 'voice');
    this.settings = settings;
    this.system = system;
    this.timeout = timeout;
    // Only a crash leaves a recording.
    this.swept = this.remove(this.folder);
  }

  /** whisper-cli can hold a file for a moment after it was stopped. */
  private remove(path: string) {
    return rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      .catch((error: NodeJS.ErrnoException) => console.error('Dashboard voice: a recording could not be removed:', error.code));
  }

  private async find() {
    const { whisper, model } = await this.settings() ?? {};
    const path = whisper ?? findExecutable('whisper-cli', this.system);
    return { set: whisper !== undefined, whisper: path !== undefined && await isFile(path) ? path : undefined,
      named: model, model: model !== undefined && await isFile(model) ? model : undefined };
  }

  async state(): Promise<VoiceState> {
    const { platform } = this.system;
    try {
      const { set, whisper, named, model } = await this.find();
      return { ready: Boolean(whisper && model), platform, whisper: whisper ? 'found' : set ? 'missing' : 'unset',
        model: model ? 'found' : named ? 'missing' : 'unset', ...named && { name: basename(named) } };
    } catch (error) {
      return { ready: false, platform, whisper: 'unset', model: 'unset', error: (error as Error).message };
    }
  }

  async transcribe(body: AsyncIterable<Buffer>, signal: AbortSignal) {
    const wav = await readRecording(body);
    await this.swept;
    const { whisper, model } = await this.find();
    if (!whisper || !model) throw new Refused('Dictation is not set up on this machine. See Update.');
    if (this.running) throw new Refused('Another recording is being written down. Try again in a moment.');
    const running = this.running = new AbortController();
    const name = `${randomUUID()}.wav`;
    const file = join(this.folder, name);
    try {
      await mkdir(this.folder, { recursive: true, mode: 0o700 });
      await writeFile(file, wav, { mode: 0o600, flag: 'wx' });
      return { text: wordsOf(await this.run([whisper, '-m', model, '-f', name, '-l', 'auto', '-nt', '-np'],
        AbortSignal.any([signal, running.signal]))) };
    } finally {
      await this.remove(file);
      this.running = undefined;
    }
  }

  /** The recording is named without its folder, as whisper-cli reads its arguments in the system's code page on Windows. */
  private run(command: string[], signal: AbortSignal) {
    const { file, args, verbatim } = commandLine(command);
    return new Promise<string>((resolve, reject) => {
      const child = execFile(file, args, { cwd: this.folder, signal, timeout: this.timeout, windowsHide: true, encoding: 'utf8',
        maxBuffer: 1024 * 1024, windowsVerbatimArguments: verbatim }, (error, stdout, stderr) => {
        if (!error) { resolve(stdout); return; }
        if (signal.aborted) { reject(new Untold('Stopped')); return; }
        if (error.killed) { reject(new Untold('whisper-cli took too long. A smaller model is faster.')); return; }
        const last = stderr.trim().split(/\r?\n/).pop() || (typeof error.code === 'string' ? error.code : `exit code ${error.code}`);
        reject(new Untold(`whisper-cli failed: ${last}`.slice(0, 300)));
      });
      child.stdin?.end();
    });
  }

  get busy() { return this.running !== undefined; }

  close() { this.running?.abort(); }
}
