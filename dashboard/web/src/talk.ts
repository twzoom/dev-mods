import type { TranscriptEntry, TranscriptPart } from './state';

/** How many entries the page holds, which is also the most the server gives. */
export const MOST = 2000;
export type Shown = { entries: TranscriptEntry[]; earlier: boolean; problem?: string };

/** What the page shows once `part` arrived. The oldest entries go beyond `most`. */
export function added(shown: Shown | undefined, part: TranscriptPart, most = MOST): Shown {
  const before = shown?.entries ?? [];
  // What was read before stays in view while the file can't be read.
  if (part.problem) return { entries: before, earlier: shown?.earlier ?? false, problem: part.problem };
  const entries = part.reset ? part.entries : [...before, ...part.entries];
  const kept = entries.length > most ? entries.slice(-most) : entries;
  return { entries: kept, earlier: kept.length < entries.length || (part.reset ? part.earlier === true : shown?.earlier ?? false) };
}

export type Result = { failed: boolean; text: string };
export type Line = { key: string; at?: number } & (
  | { kind: 'owner' | 'agent' | 'note'; text: string }
  | { kind: 'call'; tool: string; about: string; text: string; result?: Result; /** It never gets one, as a new prompt followed. */ cut?: true });

/** One line per message and per call, with each result at its call. A result whose call is further up is left out. */
export function talkOf(entries: TranscriptEntry[]): Line[] {
  const calls = new Map<string, Extract<Line, { kind: 'call' }>>();
  const lines: Line[] = [];
  for (const entry of entries) {
    if (entry.kind === 'result') {
      const call = calls.get(entry.call);
      if (call) call.result = { failed: entry.failed, text: entry.text };
    } else if (entry.kind === 'call') {
      const { key, at, kind, tool, about, text } = entry;
      const line = { key, at, kind, tool, about, text };
      calls.set(entry.call, line);
      lines.push(line);
    } else {
      // An agent that was stopped in the middle of a call goes on with a prompt.
      if (entry.kind === 'owner') for (const call of calls.values()) if (!call.result) call.cut = true;
      lines.push(entry);
    }
  }
  return lines;
}
