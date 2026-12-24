/** The questions and permission prompts of agents: how the page shows them, and the files Claude's hook waits on. */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Refused } from './git.ts';
import type { AgentAsk, AskAnswer, AskQuestion } from '../types.ts';

/** agent-events' `ask.py` touches its file several times a second. */
const FRESH = 10_000;
/** After the machine slept every file looks old for a moment, so a stale one goes only after it stayed so. */
const FORGET = 60_000;
/** These tools describe a call in words of the agent, which are no part of what runs. */
const COMMENTED = ['Bash', 'PowerShell'];
const COMMENT = 1000;
/** A prompt longer than this can't be judged on a row, so it stays in the terminal. */
const SHOWN = 20_000;
const FILE = /^([\w-]{1,128})\.([a-f0-9]{16})\.(ask|answer|taken|part)$/;

/** Text as it is: characters that hide or reorder others show as their code. */
export const visible = (text: string) => text.replace(/\r\n/g, '\n')
  .replace(/[^\P{C}\n\t]|[\u2028\u2029]/gu, char => `\\u{${char.codePointAt(0)!.toString(16)}}`);

const lines = (mark: string, text: string) => text.split('\n').map(line => mark + line).join('\n');

/** A tool call with every one of its fields, the ones that matter most first. */
export function describe(input: Record<string, unknown>): string {
  const { command, file_path: path, content, old_string: before, new_string: after, ...rest } = input;
  const plain = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return visible([
    ...command !== undefined ? [plain(command)] : [],
    ...path !== undefined ? [plain(path)] : [],
    ...before !== undefined ? [lines('-', plain(before))] : [],
    ...after !== undefined ? [lines('+', plain(after))] : [],
    ...content !== undefined ? [lines('+', plain(content))] : [],
    ...Object.entries(rest).map(([key, value]) => `${key}: ${plain(value)}`),
  ].join('\n'));
}

/** A permission prompt, unless it is empty or too long to be shown in full. */
export function permission(id: string, at: number, tool: string, text: string, reason?: unknown): AgentAsk | undefined {
  if (!text.trim() || text.length > SHOWN) return;
  return { id, at, kind: 'permission', tool: visible(tool), text,
    ...typeof reason === 'string' && reason && { reason: visible(reason.length > COMMENT ? `${reason.slice(0, COMMENT)}…` : reason) } };
}

/** Claude names a question by its text. */
function questions(input: Record<string, unknown>): AskQuestion[] | undefined {
  if (!Array.isArray(input.questions) || !input.questions.length) return;
  const found: AskQuestion[] = [];
  for (const item of input.questions) {
    if (typeof item?.question !== 'string' || !item.question || !Array.isArray(item.options)
      || !item.options.every(option => typeof option?.label === 'string' && option.label)) return;
    found.push({ id: item.question, question: item.question, multi: item.multiSelect === true, other: true,
      header: typeof item.header === 'string' ? item.header : undefined,
      options: item.options.map(({ label, description }) => ({ label, ...typeof description === 'string' && { description } })) });
  }
  return new Set(found.map(item => item.id)).size === found.length ? found : undefined;
}

/** Refuses an answer that does not fit what was asked. */
export function check(ask: AgentAsk, answer: AskAnswer) {
  if (ask.kind === 'permission') {
    if (!('allow' in answer)) throw new Refused('That agent asks for a permission. Look at it again.');
    return;
  }
  const shares = 'answers' in answer && answer.shares || {};
  const fits = 'answers' in answer && Object.keys(answer.answers).length === ask.questions.length
    && Object.keys(shares).every(key => ask.questions.some(({ id, other }) => id === key && other))
    && ask.questions.every(({ id, options, multi, other }) => {
      const given = Object.hasOwn(answer.answers, id) ? answer.answers[id] : [];
      // Shared files are an answer of their own, beside or without another.
      return (given.length > 0 || Object.hasOwn(shares, id)) && (multi || given.length <= 1) && given.every(text => text.trim() !== '')
        && given.filter(text => !options.some(option => option.label === text)).length <= (other ? 1 : 0);
    });
  if (!fits) throw new Refused('Answer every question. If that agent asks something else now, look at it again.');
}

/** What an agent is told of the files shared for a question, by the question's ID. */
export type Blocks = ReadonlyMap<string, string>;

export const GONE = 'That was already answered, or the agent no longer waits for it.';
type Open = { ask: AgentAsk; session: string };

export class Asks {
  private readonly folder: string;
  private readonly now: () => number;
  private readonly patience: number;
  /** Per file name, what it asks; `undefined` when only the terminal can show it. */
  private open = new Map<string, Open | undefined>();
  private stale = new Map<string, number>();
  /** When each session last had a prompt open, also one that only the terminal can show. */
  readonly seen = new Map<string, number>();
  /** Answered here or elsewhere. Their hook can still be there for a while. */
  private closed = new Set<string>();

  constructor(directory: string, now = Date.now, patience = 5000) {
    this.folder = join(directory, 'asks'); this.now = now; this.patience = patience;
  }

  /**
   * What each session waits for, oldest first. A prompt that is once `over` never comes back.
   * A session with nothing but prompts that only the terminal can show has an empty list.
   */
  async read(over: (session: string, ask: AgentAsk) => boolean = () => false): Promise<Map<string, AgentAsk[]>> {
    const open: typeof this.open = new Map();
    const stale: typeof this.stale = new Map();
    const found = new Map<string, AgentAsk[]>();
    for (const name of await readdir(this.folder).catch(() => [] as string[])) {
      const [, session, id, kind] = FILE.exec(name) ?? [];
      if (!session) continue;
      const path = join(this.folder, name);
      const info = await stat(path).catch(() => undefined);
      if (!info) continue;
      if (this.now() - info.mtimeMs > FRESH) {
        const since = this.stale.get(name) ?? this.now();
        if (this.now() - since >= FORGET) await rm(path, { force: true }).catch(() => {});
        else stale.set(name, since);
        continue;
      }
      if (kind !== 'ask') continue;
      const item = this.open.has(id) ? this.open.get(id) : await this.parse(path, session, id);
      open.set(id, item);
      this.seen.set(session, this.now());
      if (!item) found.set(session, []);
    }
    this.open = open;
    this.stale = stale;
    for (const id of this.closed) if (!open.has(id)) this.closed.delete(id);
    for (const [id, item] of open) if (item && over(item.session, item.ask)) this.closed.add(id);
    for (const [id, item] of open) {
      if (!item || this.closed.has(id)) continue;
      found.set(item.session, [...found.get(item.session) ?? [], item.ask].sort((a, b) => a.at - b.at));
    }
    return found;
  }

  private async parse(path: string, session: string, id: string): Promise<Open | undefined> {
    let line: any;
    try { line = JSON.parse(await readFile(path, 'utf8')); } catch { return; }
    if (line?.v !== 1 || line.id !== id || line.session !== session || !Number.isSafeInteger(line.time)
      || typeof line.tool !== 'string' || typeof line.input !== 'object' || !line.input) return;
    const sub = line.agent ? { sub: true as const } : {};
    if (line.tool === 'AskUserQuestion') {
      const asked = questions(line.input);
      return asked && { session, ask: { id, at: line.time, ...sub, kind: 'question', questions: asked } };
    }
    const { description, ...call } = line.input;
    const comment = COMMENTED.includes(line.tool) && typeof description === 'string' && description.length <= COMMENT;
    const ask = permission(id, line.time, line.tool, describe(comment ? call : line.input), comment ? description : undefined);
    return ask && { session, ask: { ...ask, ...sub } };
  }

  /** Hands the answer to the hook. It resolves once the agent took it. */
  async answer(session: string, id: string, answer: AskAnswer, blocks: Blocks = new Map()): Promise<void> {
    const found = this.open.get(id);
    if (!found || found.session !== session || this.closed.has(id)) throw new Refused(GONE);
    check(found.ask, answer);
    const name = join(this.folder, `${session}.${id}`);
    const waits = async () => this.now() - (await stat(`${name}.ask`).catch(() => ({ mtimeMs: 0 }))).mtimeMs <= FRESH;
    // Set before the first wait, so a second click finds it.
    this.closed.add(id);
    let taken = false;
    try {
      if (!await waits()) throw new Refused(GONE);
      await mkdir(this.folder, { recursive: true });
      const data = 'answers' in answer
        ? { answers: Object.fromEntries(Object.entries(answer.answers).map(([key, given]) =>
          [key, [given.join(', '), blocks.get(key)].filter(Boolean).join('\n\n')])) } : answer;
      await writeFile(`${name}.part`, JSON.stringify(data), { mode: 0o600 });
      await rename(`${name}.part`, `${name}.answer`);
      const until = performance.now() + this.patience;
      const left = () => stat(`${name}.answer`).then(() => true, () => false);
      while (await left() && await waits() && performance.now() < until) await new Promise(done => { setTimeout(done, 50); });
      // Whoever removes the file has the answer: the hook by renaming it, or this.
      taken = await rm(`${name}.answer`).then(() => false, error => error.code === 'ENOENT');
      if (!taken) throw new Refused(await waits() ? 'The agent did not take the answer. Try again, or answer it in its terminal.' : GONE);
    } finally { if (!taken) this.closed.delete(id); }
  }
}
