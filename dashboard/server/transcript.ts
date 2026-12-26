/**
 * An agent's transcript as the page shows it: its messages, its tool calls and what they answered.
 * It goes to the page that asked for it and nowhere else.
 */
import { open, stat, type FileHandle } from 'node:fs/promises';
import type { SessionHost, TranscriptEntry, TranscriptPart } from '../types.ts';

/** How much of one text the page gets. */
const SHOWN = 4000;
const ABOUT = 200;
const FIRST_READ = 256 * 1024;
const LARGEST_READ = 4 * 1024 * 1024;
/** More than this at once is not followed line by line; it begins again from the end. */
const LEAP = 16 * 1024 * 1024;
const NEWLINE = 10;

/** An entry without its key, which tells where it stands in the file. */
type Found = TranscriptEntry extends infer Entry ? Entry extends unknown ? Omit<Entry, 'key' | 'at'> : never : never;

const text = (value: unknown) => typeof value === 'string' ? value : '';
const cut = (value: string) => value.length > SHOWN ? `${value.slice(0, SHOWN)}\n… ${(value.length - SHOWN).toLocaleString('en')} more characters` : value;

/** What a call is about, by the first of these inputs that it has. */
const MAIN = ['command', 'file_path', 'path', 'notebook_path', 'pattern', 'query', 'url', 'description', 'skill', 'prompt', 'message', 'input'];

function callOf(id: unknown, tool: unknown, input: unknown, cwd: string): Found | undefined {
  if (typeof id !== 'string') return;
  const fields: [string, unknown][] = typeof input === 'object' && input ? Object.entries(input) : [['input', input]];
  const plain = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  const main = MAIN.map(name => fields.find(([key, value]) => key === name && text(value).trim())).find(Boolean);
  let about = text(main?.[1]).trim().split(/\r?\n/, 1)[0];
  // The folder is the same on every line, and the page names the worktree already.
  if (cwd && about.startsWith(cwd) && /^[\\/]/.test(about.slice(cwd.length))) about = about.slice(cwd.length + 1).replaceAll('\\', '/');
  const whole = fields.length === 1 ? plain(fields[0][1]) : fields.map(([name, value]) => `${name}: ${plain(value)}`).join('\n');
  return { kind: 'call', call: id, tool: text(tool) || 'tool', about: about.length > ABOUT ? `${about.slice(0, ABOUT)}…` : about, text: cut(whole) };
}

/** A tool's answer as text. A picture is only named, as its bytes are of no use here. */
function answerOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => typeof part?.text === 'string' ? part.text : part?.type === 'tool_reference' ? text(part.tool_name)
    : part?.type ? `[${String(part.type).replace(/^input_/, '')}]` : '').filter(Boolean).join('\n');
}

const tag = (from: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(from)?.[1].trim();

/** What stands in a prompt: the owner's words, a slash command, or a notice that the CLI wrote itself. */
function promptOf(raw: string): Found | undefined {
  const words = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!words || /^(?:<local-command-|<environment_context>|# AGENTS\.md instructions)/.test(words)) return;
  if (words.startsWith('<task-notification>')) return { kind: 'note', text: cut(tag(words, 'summary') || 'Something it launched ended') };
  if (words.startsWith('<command-')) {
    const name = tag(words, 'command-name');
    return name ? { kind: 'owner', text: cut([name, tag(words, 'command-args')].filter(Boolean).join(' ')) } : undefined;
  }
  return { kind: 'owner', text: cut(words) };
}

const some = (...found: (Found | undefined)[]) => found.filter(item => item !== undefined);
const said = (words: string): Found | undefined => words.trim() ? { kind: 'agent', text: cut(words.trim()) } : undefined;

function claude(line: any): Found[] {
  if (line.isSidechain || line.isMeta) return [];
  // What arrives in the middle of a turn, from the owner or as a notice, stands only here. `isMeta` marks another agent's words.
  if (line.type === 'attachment') {
    const { type, prompt, isMeta } = line.attachment ?? {};
    if (type !== 'queued_command' || isMeta) return [];
    return some(...(Array.isArray(prompt) ? prompt.map(part => text(part?.text)) : [text(prompt)]).map(promptOf));
  }
  if ((line.type !== 'assistant' && line.type !== 'user')) return [];
  if (line.isCompactSummary) return [{ kind: 'note', text: 'The conversation so far was summarized' }];
  const { content } = line.message ?? {};
  const parts: any[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  return some(...parts.map((part): Found | undefined => {
    if (part?.type === 'text') return line.type === 'user' ? promptOf(text(part.text)) : said(text(part.text));
    if (part?.type === 'tool_use') return callOf(part.id, part.name, part.input, text(line.cwd));
    if (part?.type === 'tool_result' && typeof part.tool_use_id === 'string') {
      return { kind: 'result', call: part.tool_use_id, failed: part.is_error === true, text: cut(answerOf(part.content)) };
    }
  }));
}

function codex({ payload }: any): Found[] {
  const { type } = payload ?? {};
  if (type === 'message') {
    const words = (Array.isArray(payload.content) ? payload.content : []).map((part: any) => text(part?.text)).join('\n\n');
    return some(payload.role === 'assistant' ? said(words) : payload.role === 'user' ? promptOf(words) : undefined);
  }
  if (type === 'function_call') {
    let input: unknown = payload.arguments;
    try { input = JSON.parse(payload.arguments); } catch { /* Shown as it is. */ }
    return some(callOf(payload.call_id, payload.name, input, ''));
  }
  if (type === 'custom_tool_call') return some(callOf(payload.call_id, payload.name, payload.input, ''));
  if ((type === 'function_call_output' || type === 'custom_tool_call_output') && typeof payload.call_id === 'string') {
    const words = answerOf(payload.output);
    // Codex has no field for a failure, only its first lines.
    return [{ kind: 'result', call: payload.call_id, failed: /^(?:Script failed|(?:Process exited with|Exit) code:? [1-9])/m.test(words.slice(0, 300)), text: cut(words) }];
  }
  return [];
}

/** What one line of either CLI's transcript shows. `offset` is where the line starts, so an entry keeps its key when it is read again. */
export function entriesOf(line: any, offset: number): TranscriptEntry[] {
  if (typeof line !== 'object' || !line) return [];
  const at = Date.parse(line.timestamp);
  return (line.type === 'response_item' ? codex(line) : claude(line))
    .map((entry, index) => ({ key: `${offset}:${index}`, ...Number.isFinite(at) && { at }, ...entry }));
}

/** The entries of whole lines, and where the last of these lines ends. What follows it is still being written. */
function parse(data: Buffer, start: number): { entries: TranscriptEntry[]; end: number } {
  const entries: TranscriptEntry[] = [];
  let from = 0;
  for (let to: number; (to = data.indexOf(NEWLINE, from)) >= 0; from = to + 1) {
    let line: unknown;
    try { line = JSON.parse(data.toString('utf8', from, to)); } catch { continue; }
    entries.push(...entriesOf(line, start + from));
  }
  return { entries, end: start + from };
}

async function readAt(file: FileHandle, start: number, length: number) {
  const data = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(data, filled, length - filled, start + filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return data.subarray(0, filled);
}

/** Follows one transcript: its last `count` entries first, and then what is added. */
export class Follow {
  private path: string | undefined;
  private file = 0;
  /** Where the last whole line ended, and how large the file was then. */
  private offset = 0;
  private size = 0;
  private readonly count: number;

  constructor(count: number) { this.count = count; }

  /** What is new since the last call, or nothing. After a file that could not be read, the next one starts again. */
  async next(path: string): Promise<TranscriptPart | undefined> {
    try { return await this.read(path); }
    catch (error) { this.path = undefined; throw error; }
  }

  private async read(path: string): Promise<TranscriptPart | undefined> {
    const info = await stat(path);
    const same = path === this.path && info.ino === this.file && info.size >= this.size;
    if (same && info.size === this.size) return;
    const file = await open(path, 'r');
    try {
      if (same && info.size - this.offset <= LEAP) {
        const { entries, end } = parse(await readAt(file, this.offset, info.size - this.offset), this.offset);
        Object.assign(this, { offset: end, size: info.size });
        return entries.length ? { entries } : undefined;
      }
      const { entries, start, end } = await this.last(file, info.size);
      Object.assign(this, { path, file: info.ino, offset: end, size: info.size });
      return { reset: true, entries: entries.slice(-this.count), ...(entries.length > this.count || start > 0) && { earlier: true } };
    } finally { await file.close(); }
  }

  /** Reads back from the end, block by block, until there are enough entries or the file begins. `start` is how far it came. */
  private async last(file: FileHandle, size: number) {
    let entries: TranscriptEntry[] = [];
    let start = size;
    let end: number | undefined;
    /** The end of a line that begins before what was read. */
    let rest: Buffer = Buffer.alloc(0);
    for (let length = FIRST_READ; start > 0 && entries.length < this.count; length = Math.min(length * 4, LARGEST_READ)) {
      const from = Math.max(0, start - length);
      const data = Buffer.concat([await readAt(file, from, start - from), rest]);
      start = from;
      const skipped = from ? data.indexOf(NEWLINE) + 1 : 0;
      rest = data;
      if (from && !skipped) continue;
      const found = parse(data.subarray(skipped), from + skipped);
      end ??= found.end;
      entries = [...found.entries, ...entries];
      rest = Buffer.from(data.subarray(0, skipped));
    }
    return { entries, start, end: end ?? 0 };
  }
}

/** What a page can follow: each call of the answer gives what is new. Nothing for a session without a transcript. */
export type TranscriptRequests = (host: SessionHost, id: string, count: number) => (() => Promise<TranscriptPart | undefined>) | undefined;
