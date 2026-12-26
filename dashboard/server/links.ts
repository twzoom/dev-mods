// What issues wait for: read from GitHub for a batch, and kept per repository for the suggestion of the next issue.
import type { Blocker } from '../types.ts';
import { textLinks, waiting, type Link, type Picked } from './batchOrder.ts';
import type { GitHub, IssueLinks } from './github.ts';
import type { Repo } from './repos.ts';

type Source = Pick<GitHub, 'linked' | 'isOpen'>;

/** Links to other repositories keep their name; those to this one lose it. */
const outside = (repo: Repo, name?: string) => name && name.toLowerCase() !== `${repo.owner}/${repo.name}`.toLowerCase() ? name : undefined;

/**
 * An issue's blocked-by links, the ones its text lists and, with `parts`, its sub-issues. `known` is what the list of issues
 * said about it, which saves reads. `isOpen` tells for this repository. Fails when something can't be read.
 */
export async function readLinks(github: Source, repo: Repo, issue: Pick<Picked, 'number' | 'text'>, known: IssueLinks | undefined,
  isOpen: (number: number) => boolean, parts = true): Promise<Link[]> {
  const found: Link[] = [];
  const add = (name: string | undefined, number: number, open: boolean, why: Link['why']) => {
    const other = outside(repo, name);
    found.push({ number, open, why, ...other && { repo: other } });
  };
  // `undefined`: the list did not say whether there are any, so ask.
  if (known?.blocked !== false) {
    for (const link of await github.linked(repo, issue.number, 'dependencies/blocked_by')) add(link.repo, link.number, link.open, 'link');
  }
  for (const { repo: name, number } of textLinks(issue.text)) {
    const other = outside(repo, name);
    add(name, number, other ? await github.isOpen(repo, other, number) : isOpen(number), 'link');
  }
  if (parts && known?.parts !== false) {
    for (const link of await github.linked(repo, issue.number, 'sub_issues')) add(link.repo, link.number, link.open, 'part');
  }
  return found;
}

/** For how many issues of a repository links are read at each refresh. The others follow at the next ones. */
const READS = 50;

/** A repository's open issues as the last snapshot has them. */
export type OpenIssues = { issues: Pick<Picked, 'number' | 'text'>[]; prs: Set<number>; links?: Map<number, IssueLinks> };
export type IssueWait = { blockers: Blocker[]; unsure?: true };

/** What the open issues of one repository wait for, as far as GitHub told. */
export class Waits {
  /** What was read of an issue, what the snapshot said of it then and when it was tried. Without `links` it could not be read. */
  private read = new Map<number, { key: string; tried: number; links?: Link[] }>();
  private tries = 0;
  private readonly github: Source & Pick<GitHub, 'assertAvailable'>;
  private readonly repo: Repo;
  constructor(github: Source & Pick<GitHub, 'assertAvailable'>, repo: Repo) { this.github = github; this.repo = repo; }

  /** An issue whose snapshot says it all needs no read. */
  private look(open: OpenIssues, { number, text }: OpenIssues['issues'][number]) {
    const known = open.links?.get(number), listed = textLinks(text);
    const elsewhere = listed.some(link => outside(this.repo, link.repo));
    return { known, listed, key: JSON.stringify([known?.blocked, known?.parts, known?.counts, listed]),
      reads: known?.blocked !== false || known.parts !== false || elsewhere,
      // Only an answer tells whether these changed.
      silent: known?.blocked === undefined || known.parts === undefined || elsewhere };
  }

  private isOpen(open: OpenIssues) {
    const numbers = new Set([...open.issues.map(issue => issue.number), ...open.prs]);
    return (number: number) => numbers.has(number);
  }

  /** Whether what was read no longer explains what the snapshot says. */
  private lacks(known: IssueLinks | undefined, links: Link[], isOpen: (number: number) => boolean) {
    const none = (why: Link['why']) => !links.some(link => link.why === why && (link.repo ? link.open : isOpen(link.number)));
    return Boolean(known?.blocked && none('link') || known?.parts && none('part'));
  }

  /**
   * Reads what the snapshot leaves open and was not read yet, then again what it can't tell of, the longest ago first. Stops,
   * with what it has, once `active` says no or the host takes no more requests.
   */
  async refresh(open: OpenIssues, active: () => boolean) {
    const isOpen = this.isOpen(open);
    for (const number of this.read.keys()) if (!isOpen(number)) this.read.delete(number);
    const due = open.issues.flatMap(issue => {
      const look = this.look(open, issue), read = this.read.get(issue.number);
      const fresh = read?.key !== look.key;
      if (!look.reads || !fresh && !look.silent && read.links && !this.lacks(look.known, read.links, isOpen)) return [];
      return [{ issue, ...look, tried: fresh ? 0 : read.tried }];
    }).sort((a, b) => a.tried - b.tried || a.issue.number - b.issue.number).slice(0, READS);
    for (const { issue, known, key } of due) {
      if (!active()) return;
      const tried = ++this.tries;
      try { this.read.set(issue.number, { key, tried, links: await readLinks(this.github, this.repo, issue, known, isOpen) }); }
      catch {
        try { this.github.assertAvailable(this.repo.host); } catch { return; }
        this.read.set(issue.number, { key, tried });
      }
    }
  }

  /** Per open issue, what holds it up. `unsure`: something may that is not in `blockers`. */
  view(open: OpenIssues): Map<number, IssueWait> {
    const isOpen = this.isOpen(open);
    const unsure = new Set<number>();
    const links = new Map(open.issues.map(issue => {
      const { known, listed, key, reads } = this.look(open, issue);
      const read = this.read.get(issue.number);
      const told = reads && read?.key === key ? read.links : undefined;
      // The snapshot knows best what is open here, as links are read after it.
      const found: Link[] = (told ?? listed.filter(link => !outside(this.repo, link.repo)).map(({ number }) => ({ number, open: true, why: 'link' as const })))
        .map(link => link.repo ? link : { ...link, open: isOpen(link.number) });
      if (reads && !told || this.lacks(known, found, isOpen)) unsure.add(issue.number);
      return [issue.number, found];
    }));
    const rule = waiting(links);
    return new Map([...links].map(([number, found]) => {
      const seen = new Set<string>();
      const all: Blocker[] = [...rule.links(number).map(other => ({ number: other, why: 'link' as const })),
        ...rule.parts(number).map(other => ({ number: other, why: 'part' as const })),
        ...found.filter(link => link.open && link.repo).map(({ repo, number: other, why }) => ({ repo, number: other, why }))];
      const blockers = all.filter(({ repo = '', number: other }) => {
        const name = `${repo}#${other}`.toLowerCase();
        return !seen.has(name) && seen.add(name);
      });
      return [number, { blockers, ...unsure.has(number) && { unsure: true as const } }];
    }));
  }
}
