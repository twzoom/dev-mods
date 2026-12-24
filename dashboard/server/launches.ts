/**
 * The subagents and background commands a Claude session launched, and how each ended, from its transcript.
 * Their descriptions go to the page and nowhere else.
 */
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Launch } from '../types.ts';

const CHUNK = 4 * 1024 * 1024;
const DESCRIPTION = 200;
/** Calls whose result is not read yet. More than this many are never open at once. */
const OPEN_CALLS = 200;
const AGENT = ['Agent', 'Task'];
/** The few lines that count are found before any parsing, as a transcript can have many megabytes. */
const RELEVANT = /"name":\s*"(?:Agent|Task|Bash|PowerShell|Monitor)"|"(?:backgroundTaskId|taskId|task_id|agentId|resumedAgentId|revivedAgentId)"|<task-notification>/;
const RESULTS: Record<string, Launch['result']> = { completed: 'finished', failed: 'failed', killed: 'stopped', stopped: 'stopped' };
const ID = /^[\w-]{1,128}$/;

type Call = { name: string; at: number; description?: string; type?: string };
type Tail = { offset: number; identity: string; rest: Buffer; calls: Map<string, Call>;
  /** By the tool call that first launched it. */
  launches: Map<string, Entry>;
  /** By ID, the last end of what no line launched, such as a workflow. */
  ends: Map<string, Launch> };
/** `runs`: the calls that started it, the newest last. A message can run a finished subagent again. */
type Entry = Launch & { runs: string[] };

const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const short = (value: unknown) => {
  const found = text(value)?.replace(/\s+/g, ' ').trim();
  return found && found.length > DESCRIPTION ? `${found.slice(0, DESCRIPTION)}…` : found;
};
const ofId = (tail: Tail, id: string) => [...tail.launches.values()].find(item => item.id === id);

function ends(launch: Entry, at: number, result: Launch['result']) {
  if (launch.endedAt === undefined && at >= launch.startedAt) { launch.endedAt = at; launch.result = result; }
}

/** One transcript line. Tool output can quote anything, so only the fields and line types Claude Code itself writes count. */
function take(tail: Tail, line: any) {
  const at = Date.parse(line?.timestamp);
  if (!Number.isFinite(at) || line.isSidechain) return;
  const parts: any[] = Array.isArray(line.message?.content) ? line.message.content : [];
  if (line.type === 'assistant') {
    for (const part of parts) {
      if (part?.type !== 'tool_use' || typeof part.id !== 'string') continue;
      const call = { name: String(part.name), at, description: short(part.input?.description), type: text(part.input?.subagent_type) };
      if (AGENT.includes(call.name)) {
        tail.launches.set(part.id, { toolUseId: part.id, runs: [part.id], kind: 'subagent', type: call.type,
          description: call.description, startedAt: at });
      }
      tail.calls.set(part.id, call);
      if (tail.calls.size > OPEN_CALLS) tail.calls.delete(tail.calls.keys().next().value!);
    }
    return;
  }
  const notice = line.type === 'queue-operation' ? line.operation === 'enqueue' && line.content
    : line.type === 'user' && line.origin?.kind === 'task-notification' && line.message?.content;
  if (typeof notice === 'string' && notice.startsWith('<task-notification>')) {
    // The summary and result after these can quote more of them.
    const field = (name: string) => new RegExp(`<${name}>([\\w-]{1,128})</${name}>`).exec(notice)?.[1];
    const [id, status, use] = [field('task-id'), field('status'), field('tool-use-id')];
    if (!id || !status) return;
    const launch = ofId(tail, id);
    // A notice of an earlier run can be delivered after the subagent was started again.
    if (launch && !(use && launch.runs.slice(0, -1).includes(use))) ends(launch, at, RESULTS[status] ?? 'unknown');
    if (!launch) {
      tail.ends.set(id, { id, toolUseId: use ?? id, kind: 'other', startedAt: at, endedAt: at, result: RESULTS[status] ?? 'unknown', endOnly: true });
    }
    return;
  }
  if (line.type !== 'user') return;
  const result = line.toolUseResult;
  for (const part of parts) {
    if (part?.type !== 'tool_result') continue;
    const call = tail.calls.get(part.tool_use_id);
    tail.calls.delete(part.tool_use_id);
    const launch = tail.launches.get(part.tool_use_id);
    const own = (value: unknown) => typeof value === 'string' && ID.test(value) ? value : undefined;
    if (launch?.kind === 'subagent' && launch.runs.length === 1) {
      launch.id ??= own(result?.agentId);
      if (result?.status !== 'async_launched') ends(launch, at, part.is_error ? 'failed' : 'finished');
      continue;
    }
    const command = own(result?.backgroundTaskId);
    const other = call?.name === 'Monitor' ? own(result?.taskId) : undefined;
    const id = command ?? other;
    if (id) {
      tail.launches.set(part.tool_use_id, { id, toolUseId: part.tool_use_id, runs: [part.tool_use_id], kind: command ? 'command' : 'other',
        type: command ? undefined : 'monitor', description: call?.description, startedAt: call?.at ?? at });
      continue;
    }
    const again = own(result?.resumedAgentId) ?? own(result?.revivedAgentId);
    if (again) {
      const known = ofId(tail, again);
      if (known) Object.assign(known, { startedAt: at, endedAt: undefined, result: undefined, runs: [...known.runs, part.tool_use_id] });
      else tail.launches.set(part.tool_use_id, { id: again, toolUseId: part.tool_use_id, runs: ['', part.tool_use_id], kind: 'subagent', startedAt: at });
      continue;
    }
    const stopped = own(result?.task_id);
    const over = stopped && ofId(tail, stopped);
    if (over) ends(over, at, 'stopped');
  }
}

export class Launches {
  private files = new Map<string, Tail>();
  /** Per folder of subagents, the ID behind each tool call. */
  private ids = new Map<string, string>();

  private reading: Promise<unknown> = Promise.resolve();

  /**
   * What each transcript launched, or `undefined` when it can't be read. Forgets the files not asked for.
   * Two reads at once would take the same lines twice, so they wait for each other.
   */
  read(paths: string[]): Promise<Map<string, Launch[] | undefined>> {
    const found = this.reading.then(() => this.all(paths));
    this.reading = found.catch(() => {});
    return found;
  }

  private async all(paths: string[]): Promise<Map<string, Launch[] | undefined>> {
    const wanted = new Set(paths);
    for (const path of this.files.keys()) if (!wanted.has(path)) this.files.delete(path);
    return new Map(await Promise.all([...wanted].map(async path => {
      try { return [path, await this.look(path)] as const; } catch { return [path, undefined] as const; }
    })));
  }

  private async look(path: string): Promise<Launch[]> {
    const info = await stat(path);
    const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
    let tail = this.files.get(path);
    if (!tail || tail.identity !== identity || info.size < tail.offset) {
      tail = { offset: 0, identity, rest: Buffer.alloc(0), calls: new Map(), launches: new Map(), ends: new Map() };
    }
    if (info.size > tail.offset) {
      const handle = await open(path, 'r');
      try {
        while (tail.offset < info.size) {
          const added = Buffer.alloc(Math.min(CHUNK, info.size - tail.offset));
          const { bytesRead } = await handle.read(added, 0, added.length, tail.offset);
          if (!bytesRead) break;
          tail.offset += bytesRead;
          this.lines(tail, added.subarray(0, bytesRead));
        }
      } finally { await handle.close(); }
    }
    this.files.set(path, tail);
    const folder = join(path.replace(/\.jsonl$/, ''), 'subagents');
    const launches = await Promise.all([...tail.launches.values()].map(async ({ runs, ...launch }) =>
      launch.kind === 'subagent' && launch.endedAt === undefined ? this.subagent(folder, launch, runs.length > 1) : launch));
    return [...launches, ...[...tail.ends.values()].filter(end => !launches.some(launch => launch.id === end.id))];
  }

  private lines(tail: Tail, added: Buffer) {
    const data = tail.rest.length ? Buffer.concat([tail.rest, added]) : added;
    const end = data.lastIndexOf(10) + 1;
    // A copy, so that the rest of a line does not keep its whole chunk.
    tail.rest = Buffer.from(data.subarray(end));
    for (const raw of data.subarray(0, end).toString('utf8').split('\n')) {
      if (!RELEVANT.test(raw) && ![...tail.launches.values()].some(item => !item.id && item.endedAt === undefined && raw.includes(item.toolUseId))) continue;
      try { take(tail, JSON.parse(raw)); } catch { /* Not a line this knows. */ }
    }
  }

  /** What the files of a subagent without an end say: its ID and kind, its last activity and whether it is over. */
  private async subagent(folder: string, launch: Launch, again: boolean): Promise<Launch> {
    const id = launch.id ?? await this.idOf(folder, launch.toolUseId);
    if (!id) return launch;
    const file = join(folder, `agent-${id}`);
    const meta = await readFile(`${file}.meta.json`, 'utf8').then(JSON.parse).catch(() => undefined);
    const activeAt = await stat(`${file}.jsonl`).then(info => Math.round(info.mtimeMs), () => undefined);
    const found = { ...launch, id, type: launch.type ?? text(meta?.agentType), description: launch.description ?? short(meta?.description), activeAt };
    // The mark of an earlier run can still be there.
    if (meta?.finished !== true || again || activeAt === undefined) return found;
    return { ...found, endedAt: Math.max(activeAt, launch.startedAt), result: 'finished' };
  }

  private async idOf(folder: string, call: string) {
    const known = this.ids.get(call);
    if (known) return known;
    for (const name of await readdir(folder).catch(() => [] as string[])) {
      const id = /^agent-([\w-]{1,128})\.meta\.json$/.exec(name)?.[1];
      if (!id) continue;
      const meta = await readFile(join(folder, name), 'utf8').then(JSON.parse).catch(() => undefined);
      if (typeof meta?.toolUseId === 'string') this.ids.set(meta.toolUseId, id);
    }
    return this.ids.get(call);
  }
}
