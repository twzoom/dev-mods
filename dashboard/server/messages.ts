/** The last message of an agent whose turn ended, from its transcript. It goes to the page and nowhere else. */
import { stat } from 'node:fs/promises';
import { newest } from './tail.ts';

const SHOWN = 8000;

/** The text parts of a message; anything else in it, such as a tool call, is not text. */
function textOf(content: unknown, type: string) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.flatMap(part => part?.type === type && typeof part.text === 'string' ? [part.text] : []).join('\n\n') : '';
}

/** The message in one line of either CLI's transcript. A prompt after the last message means that the turn said nothing. */
export function messageIn(line: any): string | null | undefined {
  const codex = line.type === 'response_item' && line.payload?.type === 'message';
  if (!codex && (line.isSidechain || line.isMeta)) return;
  const role = codex ? line.payload.role : line.type;
  if (role === 'assistant') return textOf(codex ? line.payload.content : line.message?.content, codex ? 'output_text' : 'text').trim() || undefined;
  if (role === 'user' && textOf(codex ? line.payload.content : line.message?.content, codex ? 'input_text' : 'text')) return null;
}

export class Messages {
  private known = new Map<string, { version: string; text?: string }>();

  /** Reads each transcript again only when it changed, and forgets those not asked for. */
  async read(paths: string[]): Promise<Map<string, string>> {
    const next: typeof this.known = new Map();
    await Promise.all(paths.map(async path => {
      const info = await stat(path).catch(() => undefined);
      if (!info) return;
      const version = `${info.size}:${info.mtimeMs}`;
      const before = this.known.get(path);
      const text = before?.version === version ? before.text : await newest(path, messageIn);
      next.set(path, { version, text });
    }));
    this.known = next;
    return new Map([...next].flatMap(([path, { text }]) =>
      text ? [[path, text.length > SHOWN ? '…' + text.slice(-SHOWN) : text] as const] : []));
  }
}
