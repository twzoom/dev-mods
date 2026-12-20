// The order of a batch, from the links between its issues and the files they name. No I/O.
import type { BatchAfter, BatchIssue } from '../types.ts';
import { namesPath } from './flights.ts';
import { Refused } from './git.ts';

/** `repo` is `owner/name`, only for an issue of another repository. */
export type Link = { repo?: string; number: number; open: boolean; why: 'link' | 'part' };
/** `text` is the title and the body. */
export type Picked = { number: number; title: string; text: string };

const LINE = /^[\s>*_+-]*(?:\[[ x]\]\s*)?[*_]*(?:depends on|blocked by)\b[\s*_]*:?[\s*_]*(.*)$/i;
const REFERENCE = /^[\s,;&*_]*(?:and\s+)?(?:([\w.-]+\/[\w.-]+))?#(\d{1,9})\b(?:\s*\([^)]*\))?/i;

/** The issues that lines starting with "Depends on" or "Blocked by" list. */
export function textLinks(body: string): { repo?: string; number: number }[] {
  const text = body.replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?(?:^ {0,3}\1|(?![\s\S]))/gm, '');
  return text.split(/\r?\n/).flatMap(line => {
    let rest = LINE.exec(line)?.[1] ?? '';
    const found = [];
    for (let match; (match = REFERENCE.exec(rest)); rest = rest.slice(match[0].length)) {
      found.push({ repo: match[1], number: Number(match[2]) });
    }
    return found;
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
 * What each issue waits for. `links` also holds the links of open sub-issues outside the batch. Refuses a loop and an
 * open dependency outside the batch. `isIssue` tells which of those can be picked too.
 */
export function order(issues: Picked[], links: Map<number, Link[]>, tracked: string[],
  isIssue: (number: number) => boolean = () => true): BatchIssue[] {
  const numbers = issues.map(issue => issue.number);
  const picked = new Set(numbers);
  const own = (number: number, why: Link['why']) => (links.get(number) ?? [])
    .filter(link => link.open && link.why === why && !link.repo && link.number !== number).map(link => link.number);
  const explicit: Edges = new Map([...links.keys()].map(number => [number, own(number, 'link')]));
  // A part that says it waits for its parent comes after it.
  const parts = (number: number) => own(number, 'part').filter(part => !reach(explicit, part).has(number));

  const outside: string[] = [];
  const add = new Set<number>();
  for (const number of numbers) {
    const missing = (name: string, why: Link['why']) => outside.push(why === 'link'
      ? `#${number} depends on ${name}, which is open and not in the batch`
      : `#${number} waits for its sub-issue ${name}, which is open and not in the batch`);
    for (const link of links.get(number) ?? []) if (link.open && link.repo) missing(`${link.repo}#${link.number}`, link.why);
    const depends = new Set(own(number, 'link'));
    for (const other of new Set([...depends, ...parts(number)])) if (!picked.has(other)) {
      missing(`#${other}`, depends.has(other) ? 'link' : 'part');
      if (isIssue(other)) add.add(other);
    }
  }
  if (outside.length) throw Object.assign(new Refused([...new Set(outside)].join('. ')), { add: [...add] });

  const after = new Map<number, BatchAfter[]>(numbers.map(number => {
    const depends = new Set(own(number, 'link'));
    return [number, [...[...depends].map(other => ({ number: other, why: 'link' as const })),
      ...[...new Set(parts(number))].filter(other => !depends.has(other)).map(other => ({ number: other, why: 'part' as const }))]];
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
  return line.map(number => ({ number, title: issues.find(issue => issue.number === number)!.title,
    after: after.get(number)!, state: 'waiting' }));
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
