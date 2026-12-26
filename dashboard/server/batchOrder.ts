// The order of a batch, from the links between its issues and the files they name. No I/O.
import type { BatchAfter, BatchIssue } from '../types.ts';
import { namesPath } from './flights.ts';
import { Refused } from './git.ts';

/** `repo` is `owner/name`, only for an issue of another repository. */
export type Link = { repo?: string; number: number; open: boolean; why: 'link' | 'part' };
/** `text` is the title and the body. */
export type Picked = { number: number; title: string; text: string };

const FENCE = /^\s*(`{3,}|~{3,})/;
const LINE = /^(?:[\s>*_+-]|\d{1,9}[.)]\s)*(?:\[[ x]\][\s*_]*)?(?:depends on|blocked by)\b(.*)/i;
/** What may stand between those words and the first issue. */
const FIRST = /^[\s,;:*_]*(?:issues?\s+)?\[?(?:[\w.-]+\/[\w.-]+)?#\d/i;
const ISSUE_URL = /https?:\/\/[\w.:-]+\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d{1,9})\b/g;

/** The lines of a Markdown text that show, without fenced code, inline code and comments. */
function shown(body: string): string[] {
  const lines: string[] = [];
  let fence: string | undefined;
  let comment = false;
  for (let line of body.split(/\r?\n/)) {
    if (fence) {
      const end = FENCE.exec(line);
      if (end?.[1].startsWith(fence) && !line.slice(end[0].length).trim()) fence = undefined;
      continue;
    }
    if (comment) {
      const end = line.indexOf('-->');
      if (end < 0) continue;
      line = line.slice(end + 3);
      comment = false;
    }
    fence = FENCE.exec(line)?.[1];
    if (fence) continue;
    line = line.replace(/`[^`]*`/g, '');
    for (let start, end; (start = line.indexOf('<!--')) >= 0 && (end = line.indexOf('-->', start + 4)) >= 0;) {
      line = line.slice(0, start) + line.slice(end + 3);
    }
    // Only a comment that begins its line hides the ones after it. Text after any other stays, to miss no link.
    comment = /^\s*<!--/.test(line);
    if (!comment) lines.push(line);
  }
  return lines;
}

/** The issues that lines starting with "Depends on" or "Blocked by" list. Text in parentheses does not count. */
export function textLinks(body: string): { repo?: string; number: number }[] {
  return shown(body).flatMap(line => {
    const rest = (LINE.exec(line)?.[1] ?? '').replace(/\([^()]*\)/g, ' ').replace(ISSUE_URL, '$1#$2');
    if (!FIRST.test(rest)) return [];
    return [...rest.matchAll(/#(\d{1,9})\b/g)].flatMap(match => {
      // The longest name GitHub allows is 39 + 1 + 100 characters.
      const before = rest.slice(Math.max(0, match.index - 140), match.index);
      const repo = /[\w.-]+\/[\w.-]+$/.exec(before)?.[0];
      return repo || !/[\w&]$/.test(before) ? [{ repo, number: Number(match[1]) }] : [];
    });
  });
}

type Edges = Map<number, number[]>;

/** Everything `from` waits for, directly or through others. */
function reach(edges: Edges, from: number) {
  const seen = new Set<number>();
  const next = [...edges.get(from) ?? []];
  for (let number; (number = next.pop()) !== undefined;) {
    if (seen.has(number)) continue;
    seen.add(number);
    next.push(...edges.get(number) ?? []);
  }
  return seen;
}

function findLoop(edges: Edges): number[] | undefined {
  const done = new Set<number>();
  const visit = (number: number, path: number[]): number[] | undefined => {
    if (path.includes(number)) return [...path.slice(path.indexOf(number)), number];
    if (done.has(number)) return;
    for (const other of edges.get(number) ?? []) {
      const loop = visit(other, [...path, number]);
      if (loop) return loop;
    }
    done.add(number);
  };
  for (const number of edges.keys()) {
    const loop = visit(number, []);
    if (loop) return loop;
  }
}

/** What each issue waits for in its own repository: its open links, and its open parts. */
export function waiting(links: Map<number, Link[]>) {
  const own = (number: number, why: Link['why']) => (links.get(number) ?? [])
    .filter(link => link.open && link.why === why && !link.repo && link.number !== number).map(link => link.number);
  const explicit: Edges = new Map([...links.keys()].map(number => [number, own(number, 'link')]));
  return { links: (number: number) => own(number, 'link'),
    // A part that says it waits for its parent comes after it.
    parts: (number: number) => own(number, 'part').filter(part => !reach(explicit, part).has(number)) };
}

/** Each issue after the ones it waits for, the lowest number first among those that are free. */
function sorted(numbers: number[], edges: Edges) {
  const left = new Set([...numbers].sort((a, b) => a - b));
  const order: number[] = [];
  while (left.size) {
    const free = [...left].find(number => !edges.get(number)!.some(other => left.has(other)))!;
    left.delete(free);
    order.push(free);
  }
  return order;
}

/**
 * What each issue waits for. `links` also holds the links of open sub-issues outside the batch. Refuses a loop. An open
 * dependency outside the batch holds nothing up: `warnings` names it and `add` holds the ones that can be picked too,
 * as `isIssue` tells.
 */
export function order(issues: Picked[], links: Map<number, Link[]>, tracked: string[],
  isIssue: (number: number) => boolean = () => true): { issues: BatchIssue[]; warnings: string[]; add: number[] } {
  const numbers = issues.map(issue => issue.number);
  const picked = new Set(numbers);
  const { links: linked, parts } = waiting(links);

  const warnings = new Set<string>();
  const add = new Set<number>();
  for (const number of numbers) {
    const missing = (name: string, why: Link['why']) => warnings.add(why === 'link'
      ? `#${number} depends on ${name}, which is open and not in the batch`
      : `#${number} waits for its sub-issue ${name}, which is open and not in the batch`);
    for (const link of links.get(number) ?? []) if (link.open && link.repo) missing(`${link.repo}#${link.number}`, link.why);
    const depends = new Set(linked(number));
    for (const other of new Set([...depends, ...parts(number)])) if (!picked.has(other)) {
      missing(`#${other}`, depends.has(other) ? 'link' : 'part');
      if (isIssue(other)) add.add(other);
    }
  }

  const after = new Map<number, BatchAfter[]>(numbers.map(number => {
    const depends = new Set(linked(number).filter(other => picked.has(other)));
    return [number, [...[...depends].map(other => ({ number: other, why: 'link' as const })),
      ...[...new Set(parts(number))].filter(other => picked.has(other) && !depends.has(other)).map(other => ({ number: other, why: 'part' as const }))]];
  }));
  const edges: Edges = new Map([...after].map(([number, list]) => [number, list.map(item => item.number)]));
  const loop = findLoop(edges);
  if (loop) throw new Refused(`These issues wait for each other: ${loop.map(number => `#${number}`).join(' → ')}. `
    + 'Remove one of these links on GitHub, or leave one issue out');

  const files = new Map(issues.map(issue => [issue.number, new Set(tracked.filter(path => namesPath(issue.text, path)))]));
  const line = sorted(numbers, edges);
  for (const [index, number] of line.entries()) {
    // Nearest first, so an issue does not also wait for what that one already waits for.
    for (const earlier of line.slice(0, index).reverse()) {
      const shared = [...files.get(number)!].filter(path => files.get(earlier)!.has(path));
      if (!shared.length || reach(edges, number).has(earlier)) continue;
      after.get(number)!.push({ number: earlier, why: 'files', files: shared });
      edges.get(number)!.push(earlier);
    }
  }
  return { warnings: [...warnings], add: [...add], issues: line.map(number => ({ number,
    title: issues.find(issue => issue.number === number)!.title, after: after.get(number)!, state: 'waiting' })) };
}

/** The column of each issue: 0 waits for nothing, any other is one after the last it waits for. */
export function lanes(issues: Pick<BatchIssue, 'number' | 'after'>[]): Map<number, number> {
  const found = new Map<number, number>();
  const lane = (number: number): number => {
    const known = found.get(number);
    if (known !== undefined) return known;
    const after = issues.find(issue => issue.number === number)?.after ?? [];
    const value = after.length ? 1 + Math.max(...after.map(item => lane(item.number))) : 0;
    found.set(number, value);
    return value;
  };
  for (const issue of issues) lane(issue.number);
  return found;
}
