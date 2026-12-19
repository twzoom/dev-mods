/** Reads every CLI's usage limits for the Usage screen and, through `current`, for batch scheduling. */
import type { Adapter, Context, Found } from './agents.ts';
import type { LimitWindow, ToolId, ToolLimits, UsageState } from '../types.ts';

const MINUTE = 60_000;
/** How often a CLI is asked for its limits. */
const ASK = 5 * MINUTE;

export type UsageOptions = {
  adapters: Adapter[]; context: Context;
  /** What the update job knows: the CLIs, and whether it is running one now. */
  updates: { readonly busy: boolean; tool: (id: ToolId) => { found?: Found; on: boolean } | undefined };
  now?: () => number;
};

type Reading = { windows: LimitWindow[]; message?: string; at: number };

export class UsageReader {
  private readonly options: UsageOptions;
  private readonly now: () => number;
  private readonly readings = new Map<ToolId, Reading>();
  private readonly pending = new Map<ToolId, Promise<void>>();
  private closed = false;

  constructor(options: UsageOptions) { this.options = options; this.now = options.now ?? Date.now; }

  /** Starts the reads that are due. Claude's limits are a local file, so they are read every time. */
  async refresh() {
    const { adapters, updates } = this.options;
    // An update replaces executables, and reading a limit would start one again.
    if (this.closed || updates.busy) return;
    const local: Promise<void>[] = [];
    for (const adapter of adapters) {
      const tool = updates.tool(adapter.id);
      if (!adapter.limits || !tool?.on || !tool.found || this.pending.has(adapter.id)) continue;
      const file = adapter.id === 'claude';
      const last = this.readings.get(adapter.id);
      if (!file && last && this.now() - last.at < ASK) continue;
      const read = this.read(adapter, tool.found).finally(() => this.pending.delete(adapter.id));
      this.pending.set(adapter.id, read);
      // A CLI can take a while to answer, so only the file is waited for.
      if (file) local.push(read);
    }
    await Promise.all(local);
  }

  private async read(adapter: Adapter, found: Found) {
    try {
      const windows = await adapter.limits!(found, this.options.context);
      this.readings.set(adapter.id, { windows, at: this.now() });
    } catch (error) {
      const message = (error as Error).message.split(/\r?\n/)[0].slice(0, 200);
      this.readings.set(adapter.id, { windows: this.readings.get(adapter.id)?.windows ?? [], message, at: this.now() });
    }
  }

  /** Resolves once no read is running a CLI. */
  async idle() { await Promise.all(this.pending.values()); }

  /** Each tool's windows as last read. A tool the update job has not looked at yet is left out. */
  current(): ToolLimits[] {
    const now = this.now();
    return this.options.adapters.flatMap(adapter => {
      const tool = this.options.updates.tool(adapter.id);
      if (!tool || !adapter.limits) return [];
      const base = { id: adapter.id, name: adapter.name };
      if (!tool.found) return [{ ...base, state: 'missing' as const, windows: [] }];
      if (!tool.on) return [{ ...base, state: 'off' as const, windows: [] }];
      const reading = this.readings.get(adapter.id);
      if (!reading) return [];
      const windows = reading.windows.map(item => item.resetsAt !== undefined && item.resetsAt <= now
        ? { ...item, resetSinceReading: true } : item);
      const state = reading.message ? 'error' as const : windows.length ? 'ok' as const : 'none' as const;
      return [{ ...base, state, windows, ...reading.message && { message: reading.message } }];
    });
  }

  async state(): Promise<UsageState> {
    await this.refresh();
    return { limits: this.current() };
  }

  async close() {
    // Closing the Codex client ends a read that waits for it, so none is waited for here.
    this.closed = true;
  }
}
