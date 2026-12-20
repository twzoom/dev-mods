import { isIssueBranch } from '../../plugins/gh-status/hooks/gh.ts';
import type { Issue, Pr } from '../../plugins/gh-status/types/index.d.ts';
import type { FileOverlap, Flights } from '../types.ts';
import { compare, localGit, output, type Tip } from './conflicts.ts';

type Snapshot = { defaultBranch?: string; prs: Pr[]; issues: Issue[]; issueBodies?: Map<number, string> };
type Run = ReturnType<typeof localGit>;
type Heads = Map<string, string>;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function heads(text: string, prefix: string): Heads {
  const found: Heads = new Map();
  for (const line of text.split(/\r?\n/)) {
    const [oid, ref] = line.split('\t');
    if (ref?.startsWith(prefix) && oidPattern.test(oid)) found.set(ref.slice(prefix.length), oid);
  }
  return found;
}

/** Origin's branches, all or the named ones, after fetching the commits that are missing here. Fetch by object ID,
 * including fork PR heads. Leave remote-tracking refs and FETCH_HEAD alone. */
export async function remoteHeads(run: Run, prs: Pr[], known: Set<string>, available: () => void, names: string[] = []) {
  available();
  const remote = heads(output(await run(['ls-remote', '--heads', 'origin', ...names.map(name => 'refs/heads/' + name)])),
    'refs/heads/');
  for (const name of remote.keys()) if (names.length && !names.includes(name)) remote.delete(name);
  const wanted = new Set(remote.values());
  for (const pr of prs) if (pr.head && oidPattern.test(pr.head)) wanted.add(pr.head);
  const missing = [];
  for (const oid of wanted) {
    if (!known.has(oid) && (await run(['cat-file', '-e', oid + '^{commit}'])).code) missing.push(oid);
  }
  for (let i = 0; i < missing.length; i += 100) {
    available();
    output(await run(['fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules',
      '--no-auto-maintenance', '--refmap=', 'origin', ...missing.slice(i, i + 100)]));
  }
  return remote;
}

function issueFor(data: Snapshot, name: string, pr?: Pr) {
  const matches = data.issues.filter(issue => (issue.url && pr?.closes.includes(issue.url))
    || (!pr?.fork && isIssueBranch(name, issue.number)));
  return matches.length === 1 ? matches[0].number : undefined;
}

/** Preserve published PRs even while an unpushed local fix is ahead of them. */
async function resolveTips(run: Run, data: Snapshot, local: Heads, remote: Heads) {
  const base = data.defaultBranch || 'main';
  const tips: Tip[] = [];
  let main: Tip | undefined;
  const origin = new Map(remote);
  for (const pr of data.prs) {
    if (!pr.head || !oidPattern.test(pr.head)) throw Error('Missing pull request head');
    if (pr.fork) tips.push({ name: `PR #${pr.number} (${pr.branch})`, oid: pr.head, issue: issueFor(data, pr.branch, pr) });
    else origin.set(pr.branch, pr.head);
  }
  for (const name of new Set([...local.keys(), ...origin.keys()])) {
    const here = local.get(name), there = origin.get(name);
    const pr = data.prs.find(p => !p.fork && p.branch === name);
    const issue = issueFor(data, name, pr);
    let oid = there ?? here!;
    if (here && there && here !== there) {
      const ancestor = await run(['merge-base', here, there]);
      const common = ancestor.code === 1 && !ancestor.stderr ? '' : output(ancestor).trim();
      if (common === there || (common !== here && name !== base)) oid = here;
      if (name !== base && oid === here && (pr || common !== there)) {
        tips.push({ name: 'origin/' + name, oid: there, issue });
      }
    }
    if (name === base) main = { name, oid };
    else tips.push({ name, oid, issue });
  }
  if (!main) throw Error('Missing default branch');
  return { main, tips: tips.sort((a, b) => a.name.localeCompare(b.name)) };
}

/** Match whole repo-relative paths, including spaces and punctuation inside backticks. */
export function namesPath(text: string, path: string) {
  return text.includes(path) && new RegExp(`(?:^|[\\s\\x60"'(<\\[{:])(?:\\./)?${RegExp.escape(path)}`
    + `(?=$|[\\s\\x60"')>\\]},;:!?]|\\.(?=\\s|$))`, 'u').test(text);
}

export const issueText = (data: Pick<Snapshot, 'issueBodies'>, issue: Pick<Issue, 'number' | 'title'>) =>
  issue.title + '\n' + (data.issueBodies?.get(issue.number) ?? '');

export function overlaps(data: Snapshot, flights: Flights, tracked: Set<string>) {
  const paths = new Map<string, Flights['branches']>();
  for (const tip of flights.branches) for (const path of tip.files) {
    if (!tracked.has(path)) continue;
    paths.set(path, [...paths.get(path) ?? [], tip]);
  }
  const warnings = new Map<number, FileOverlap[]>();
  for (const issue of data.issues) {
    const text = issueText(data, issue);
    const hits: FileOverlap[] = [];
    for (const [path, tips] of paths) {
      if (!namesPath(text, path)) continue;
      const branches = tips.filter(t => t.issue !== issue.number).map(t => t.name);
      if (branches.length) hits.push({ path, branches });
    }
    if (hits.length) warnings.set(issue.number, hits);
  }
  return warnings;
}

export async function scan(run: Run, data: Snapshot, cached: Heads | undefined, now: number,
  previous?: Flights, available?: () => void) {
  const refs = output(await run(['for-each-ref', '--format=%(objectname)%09%(refname)', 'refs/heads', 'refs/remotes/origin']));
  const local = heads(refs, 'refs/heads/');
  const tracking = heads(refs, 'refs/remotes/origin/');
  tracking.delete('HEAD');
  const remote = available ? await remoteHeads(run, data.prs, new Set([...local.values(), ...tracking.values()]), available)
    : cached ?? tracking;
  const { main, tips } = await resolveTips(run, data, local, remote);
  const flights = await compare(run, main, tips, now, previous);
  const files = flights.branches.length && data.issues.length
    ? output(await run(['ls-tree', '-r', '--name-only', '-z', main.oid])).split('\0') : [];
  return { remote, flights, warnings: overlaps(data, flights, new Set(files)) };
}
