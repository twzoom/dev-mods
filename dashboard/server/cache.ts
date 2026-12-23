import type { CacheSettings } from './settings.ts';
import { newest } from './tail.ts';
import type { Session } from '../types.ts';

/** The tokens of one transcript line's usage entry; a subagent's and a made-up message's say nothing about the context. */
function tokens(data: any): number | undefined {
  const usage = data?.message?.usage;
  if (data?.type !== 'assistant' || data.isSidechain || !usage) return;
  const total = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens, usage.output_tokens]
    .reduce((sum: number, count) => sum + (Number.isSafeInteger(count) ? count : 0), 0);
  return total || undefined;
}

/** The context size by the transcript's last usage entry. */
export const contextSize = (path: string) => newest(path, tokens);

/** A waiting agent: its turn ended and it has nothing left to do by itself, or its idle process ended and a message goes on in it. */
const idle = (session: Session) => session.idleSince !== undefined
  && (session.group === 'needs-input' || session.group === 'review' || session.replies === true);

/** Marks the sessions whose prompt cache is about to expire or has expired. Reads no transcript before the expiry. */
export class CacheClock {
  private sizes = new Map<string, { since: number; context?: number }>();
  private readonly now: () => number;
  constructor(now = Date.now) { this.now = now; }

  async mark(sessions: Session[], settings: CacheSettings, transcript: (session: Session) => string | undefined) {
    const seen = new Set<string>();
    for (const session of sessions) {
      // Codex has no default lifetime, as its cache behavior is not checked.
      const minutes = session.host === 'claude' ? settings.claudeMinutes : settings.codexMinutes;
      if (!idle(session) || !minutes) continue;
      const expiresAt = session.idleSince! + minutes * 60_000;
      const now = this.now();
      if (now < expiresAt - settings.warnMinutes * 60_000) continue;
      session.cache = { expiresAt, warnedAt: Math.max(session.idleSince!, expiresAt - settings.warnMinutes * 60_000), expired: now >= expiresAt };
      const path = session.cache.expired && session.host === 'claude' ? transcript(session) : undefined;
      if (!path) continue;
      seen.add(path);
      let read = this.sizes.get(path);
      if (read?.since !== session.idleSince) {
        read = { since: session.idleSince!, context: await contextSize(path) };
        // A failed read is tried again on the next scan.
        if (read.context !== undefined) this.sizes.set(path, read);
      }
      session.cache.context = read.context;
    }
    for (const path of this.sizes.keys()) if (!seen.has(path)) this.sizes.delete(path);
    return sessions;
  }
}

/**
 * The cache step of one scan. A settings file that can't be read keeps the last settings that could, as the step must
 * never stop the scan.
 */
export function cacheStep(load: () => Promise<CacheSettings>, first: CacheSettings,
  transcript: (session: Session) => string | undefined, clock = new CacheClock()) {
  let settings = first;
  return async (sessions: Session[]) => {
    settings = await load().catch(() => settings);
    return clock.mark(sessions, settings, transcript);
  };
}
