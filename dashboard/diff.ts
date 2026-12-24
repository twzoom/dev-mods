/** Reads the patches GitHub gives for a pull request's files, and follows a line from one version of a file to another. */
export type Side = 'LEFT' | 'RIGHT';
/** `sign` is `\` for git's own remark, such as a missing newline at the end. */
export type PatchLine = { sign: ' ' | '+' | '-' | '\\'; old?: number; new?: number; text: string };
export type Hunk = { head: string; lines: PatchLine[] };

const HEAD = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parsePatch(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  let old = 0;
  let next = 0;
  // Only `\n` ends a line here: a file's text can hold any other separator.
  for (const row of patch.split('\n')) {
    const head = HEAD.exec(row);
    if (head) {
      [old, next] = [Number(head[1]), Number(head[2])];
      hunks.push({ head: row, lines: [] });
      continue;
    }
    const sign = row[0];
    const lines = hunks.at(-1)?.lines;
    if (!lines) continue;
    const text = row.slice(1);
    if (sign === '+') lines.push({ sign, new: next++, text });
    else if (sign === '-') lines.push({ sign, old: old++, text });
    else if (sign === ' ') lines.push({ sign, old: old++, new: next++, text });
    else if (sign === '\\') lines.push({ sign, text });
  }
  return hunks;
}

/** Where GitHub takes a comment on a line: a deleted one on the old side, any other on the new one. */
export function placeOf(line: PatchLine): { side: Side; line: number } | undefined {
  if (line.sign === '\\') return;
  return line.sign === '-' ? { side: 'LEFT', line: line.old! } : { side: 'RIGHT', line: line.new! };
}

/** The text of every line of a patch that takes a comment. */
export function offered(hunks: Hunk[]): Map<string, string> {
  return new Map(hunks.flatMap(hunk => hunk.lines.flatMap(line => {
    const place = placeOf(line);
    return place ? [[`${place.side}:${place.line}`, line.text] as const] : [];
  })));
}

/** The most cells of the table, which is one byte each. */
const CELLS = 8_000_000;
const KEEP = 1, DROP = 2, ADD = 4;

/**
 * The new number of each line of `before` that is certainly still there, both counted from 1. A line that could as well be another
 * equal one is left out, and so is everything when the two differ too much to compare.
 */
export function lineMap(before: string, after: string): Map<number, number> {
  const a = before.split('\n');
  const b = after.split('\n');
  const [n, m] = [a.length, b.length];
  // Every shortest edit script of length d stays within d of the diagonal, so the band grows until it holds them all.
  for (let band = Math.max(32, Math.abs(n - m)); ; band *= 2) {
    const width = 2 * band + 1;
    if ((n + 1) * width > CELLS) return new Map();
    const moves = new Uint8Array((n + 1) * width);
    let above = new Int32Array(width + 2).fill(1 << 29);
    for (let i = 0; i <= n; i++) {
      const row = new Int32Array(width + 2).fill(1 << 29);
      for (let k = 0; k < width; k++) {
        const j = i + k - band;
        if (j < 0 || j > m) continue;
        if (i === 0 && j === 0) { row[k + 1] = 0; continue; }
        // One diagonal on, the row above is shifted by one.
        const keep = i > 0 && j > 0 && a[i - 1] === b[j - 1] ? above[k + 1] : 1 << 29;
        const drop = i > 0 ? above[k + 2] + 1 : 1 << 29;
        const add = j > 0 ? row[k] + 1 : 1 << 29;
        const best = Math.min(keep, drop, add);
        row[k + 1] = best;
        moves[i * width + k] = (keep === best ? KEEP : 0) | (drop === best ? DROP : 0) | (add === best ? ADD : 0);
      }
      above = row;
    }
    if (above[m - n + band + 1] > band) continue;
    // The two outermost scripts: a line both keep at the same place is kept there by every one between them.
    const walk = (order: number[]) => {
      const kept = new Map<number, number>();
      for (let i = n, j = m; i > 0 || j > 0;) {
        const allowed = moves[i * width + j - i + band];
        const move = order.find(item => allowed & item);
        if (move === KEEP) kept.set(i--, j--);
        else if (move === DROP) i--;
        else j--;
      }
      return kept;
    };
    const [first, last] = [walk([DROP, KEEP, ADD]), walk([ADD, KEEP, DROP])];
    return new Map([...first].filter(([line, to]) => last.get(line) === to));
  }
}
