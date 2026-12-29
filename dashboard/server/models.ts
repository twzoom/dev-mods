/** The models each CLI offers and their effort levels, for the New session dialog. */
import { EFFORT, MODEL } from '../../plugins/gh-status/hooks/gh.ts';
import { levels } from '../choice.ts';
import type { Adapter, Context, Found } from './agents.ts';
import type { HostModels, ModelOption, SessionChoice, SessionHost, ToolId } from '../types.ts';

const MINUTE = 60_000;
const ASK = 60 * MINUTE;
const RETRY = 5 * MINUTE;
const HOSTS: SessionHost[] = ['claude', 'codex'];
const names = { claude: 'Claude', codex: 'Codex' } as const;

/** Whether a request's model and effort are absent or may go on a command line. */
export const isChoice = (choice: { model?: unknown; effort?: unknown }): choice is SessionChoice =>
  ([[choice.model, MODEL], [choice.effort, EFFORT]] as const).every(([value, pattern]) =>
    value === undefined || (typeof value === 'string' && pattern.test(value)));

/** Asks `claude` what it offers. It sends no prompt. */
export const MODELS_REQUEST = JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n';

function option(id: unknown, name: unknown, efforts: unknown): ModelOption[] {
  // Another name could not be passed on.
  if (typeof id !== 'string' || !MODEL.test(id)) return [];
  return [{ id, name: typeof name === 'string' && name ? name : id,
    efforts: Array.isArray(efforts) ? efforts.filter(effort => typeof effort === 'string' && EFFORT.test(effort)) : [] }];
}

type ClaudeModel = { value?: unknown; displayName?: unknown; supportsEffort?: boolean; supportedEffortLevels?: unknown };

/** The answer to `MODELS_REQUEST` among the lines that `claude` prints. Its own `default` entry is the dialog's Default. */
export function claudeModels(output: string): ModelOption[] {
  for (const line of output.split(/\r?\n/)) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message?.type !== 'control_response' || message.response?.request_id !== 'models') continue;
    const rows = message.response.response?.models;
    if (!Array.isArray(rows)) break;
    const options = (rows as (ClaudeModel | null)[]).flatMap(row => row?.value === 'default' ? []
      : option(row?.value, row?.displayName, row?.supportsEffort === false ? [] : row?.supportedEffortLevels));
    if (options.length) return options;
    break;
  }
  throw new Error('claude did not list its models');
}

type CodexModel = { model?: unknown; displayName?: unknown; hidden?: boolean; supportedReasoningEfforts?: { reasoningEffort?: unknown }[] };

/** Every page of `model/list`, without the hidden models. */
export async function codexModels(request: (method: string, params: object) => Promise<unknown>): Promise<ModelOption[]> {
  const options: ModelOption[] = [];
  let cursor: string | undefined;
  // A server that never ends its list must not hold the read.
  for (let page = 0; page < 20; page++) {
    const { data, nextCursor } = await request('model/list', { ...cursor && { cursor } }) as { data?: (CodexModel | null)[]; nextCursor?: string | null } ?? {};
    if (!Array.isArray(data)) break;
    options.push(...data.flatMap(row => row?.hidden ? [] : option(row?.model, row?.displayName,
      Array.isArray(row?.supportedReasoningEfforts) ? row.supportedReasoningEfforts.map(item => item?.reasoningEffort) : [])));
    if (!nextCursor) break;
    cursor = nextCursor;
  }
  if (!options.length) throw new Error('codex did not list its models');
  return options;
}

export type ModelsOptions = {
  adapters: Adapter[]; context: Context;
  /** What the update job knows: the CLIs, and whether it is running one now. */
  updates: { readonly busy: boolean; tool: (id: ToolId) => { found?: Found; on: boolean } | undefined };
  now?: () => number;
};

type Reading = HostModels & { at: number; cli: string };

export class ModelReader {
  private readonly options: ModelsOptions;
  private readonly now: () => number;
  private readonly readings = new Map<SessionHost, Reading>();
  private readonly pending = new Map<SessionHost, Promise<void>>();
  private closed = false;

  constructor(options: ModelsOptions) { this.options = options; this.now = options.now ?? Date.now; }

  /** Starts the reads that are due, and waits for none: a CLI can take a while to answer. */
  refresh() {
    const { adapters, updates } = this.options;
    // An update replaces executables, and a read would start one again.
    if (this.closed || updates.busy) return;
    for (const host of HOSTS) {
      const adapter = adapters.find(({ id }) => id === host);
      const tool = updates.tool(host);
      if (!adapter?.models || !tool?.on || !tool.found || this.pending.has(host)) continue;
      const last = this.readings.get(host);
      const cli = `${tool.found.version} ${tool.found.path}`;
      if (last?.cli === cli && this.now() - last.at < (last.problem ? RETRY : ASK)) continue;
      this.pending.set(host, this.read(host, adapter, tool.found, cli).finally(() => this.pending.delete(host)));
    }
  }

  private async read(host: SessionHost, adapter: Adapter, found: Found, cli: string) {
    let reading: HostModels;
    try { reading = { options: await adapter.models!(found, this.options.context) }; }
    catch (error) {
      const problem = (error as Error).message.split(/\r?\n/)[0].slice(0, 200);
      // Each reason is told once, not at every retry.
      if (problem !== this.readings.get(host)?.problem) console.error('Dashboard models:', problem);
      reading = { options: [], problem };
    }
    this.readings.set(host, { ...reading, at: this.now(), cli });
  }

  /** Resolves once no read is running a CLI. */
  async idle() { await Promise.all(this.pending.values()); }

  /** What each CLI offered when last read. One that was not read yet is left out. */
  state(): Partial<Record<SessionHost, HostModels>> {
    this.refresh();
    return Object.fromEntries([...this.readings].map(([host, { options, problem }]) => [host, { options, ...problem && { problem } }]));
  }

  /** Why the CLI would not take this choice. Without a list nothing is known, so the CLI decides. */
  refuses(host: SessionHost, { model, effort }: SessionChoice): string | undefined {
    const options = this.readings.get(host)?.options ?? [];
    if (!options.length) return;
    if (model && !options.some(({ id }) => id === model)) return `${names[host]} doesn't offer the model ${model}. Choose another one in New session.`;
    if (effort && !levels(options, model).includes(effort)) {
      return `${names[host]} doesn't offer the effort ${effort} for ${model ?? 'every model'}. Choose another one in New session.`;
    }
  }

  /** Closing the Codex client ends a read that waits for it, so none is waited for here. */
  close() { this.closed = true; }
}
