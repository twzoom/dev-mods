// Removes leftovers: branches whose pull request merged, their worktrees and stopped background sessions.
// Every check runs again right before each removal; anything unclear is kept.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { cleanupArgv, mergedPr, type Runner } from '../../plugins/gh-status/hooks/gh.ts';
import type { Presence } from './sessions.ts';
import { git, say, WRITE } from './git.ts';
import type { CleanupItem, CleanupPlan, CleanupResult } from '../types.ts';

export type CleanupContext = {
  /** The main checkout. */
  path: string; folder: string; owner: string; name: string;
  /** Branches with an open pull request. */
  open: string[];
  /** Runs gh, claude and py-flow's cleanup in the main checkout. */
  run: Runner;
  /** The sessions as of a new read of `claude agents`. */
  sessions: () => Promise<Presence>;
  /** A session was removed. Its hook lines stay, so the page has to be told. */
  removed?: (id: string) => Promise<unknown>;
};

type Worktree = { folder: string; branch?: string };

const id = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
const issueOf = (branch: string) => /^issue\/([1-9]\d*)-/.exec(branch)?.[1];
/** Git reports resolved paths; a session may name the same folder through a link or a Windows short name.
 * Of a folder that is gone, the part that still exists is resolved. */
export function real(path: string): string {
  try { return realpathSync.native(path); }
  catch { return dirname(path) === path ? path : join(real(dirname(path)), basename(path)); }
}
const same = (a: string, b: string) => relative(real(a), real(b)) === '';
export function within(folder: string, path: string) {
  const rest = relative(real(folder), real(path));
  return rest === '' || !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep);
}

async function read(path: string, args: string[]) {
  const result = await git(path, args);
  if (result.code || result.truncated) throw Error(say(result.stderr) || `git ${args[0]} failed`);
  return result.stdout;
}

/** The main checkout is the first. */
export async function worktrees(path: string): Promise<Worktree[]> {
  return (await read(path, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0').filter(Boolean).flatMap(record => {
    const fields = record.split('\0');
    const folder = fields.find(field => field.startsWith('worktree '))?.slice(9);
    const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice(18);
    return folder ? [{ folder, branch }] : [];
  });
}

function busy(context: CleanupContext, presence: Presence, branch: string, worktree?: string) {
  const number = issueOf(branch);
  const folders = [...worktree ? [worktree] : [],
    ...number ? [`${context.path}${sep}.claude${sep}worktrees${sep}${number}`] : []];
  return presence.places.some(place => place.busy && (
    place.cwds.some(cwd => folders.some(folder => within(folder, cwd)))
    || number !== undefined && place.repo === context.folder && place.issue === Number(number)));
}

/** Why a merged branch has to stay, or nothing. */
async function keep(context: CleanupContext, presence: Presence, branch: string, head: string,
  pr: { number: number; head: string }, trees: Worktree[], branches: string[]) {
  if (head !== pr.head) return `has commits that are not in PR #${pr.number}`;
  const number = issueOf(branch);
  if (number && branches.filter(other => issueOf(other) === number).length > 1) return `several issue/${number}- branches`;
  const [main, ...linked] = trees;
  if (main?.branch === branch) return `checked out in ${context.folder}`;
  const tree = linked.find(item => item.branch === branch);
  if (tree) {
    const changed = await git(tree.folder, ['status', '--porcelain', '--untracked-files=all']);
    if (changed.code) return `${tree.folder} can't be read`;
    if (changed.stdout) return `uncommitted changes in ${tree.folder}`;
  }
  if (!presence.fresh && (tree || number)) return 'the agent sessions could not be read';
  if (busy(context, presence, branch, tree?.folder)) return 'an agent is running';
}

async function heads(path: string) {
  return new Map((await read(path, ['for-each-ref', '--format=%(refname:lstrip=2)%00%(objectname)', 'refs/heads']))
    .split('\n').filter(Boolean).map(line => line.split('\0') as [string, string]));
}

/** A background Claude session that has stopped in the main checkout, so removing it has no worktree to delete. */
function stopped(context: CleanupContext, presence: Presence) {
  return presence.stopped.filter(session => same(context.path, session.cwd));
}

export async function cleanupPlan(context: CleanupContext): Promise<CleanupPlan> {
  const presence = await context.sessions();
  const items: CleanupItem[] = stopped(context, presence).map(({ short, name, cwd }) =>
    ({ id: id('session', short, cwd), action: 'remove', session: { short, name } }));
  const all = await heads(context.path);
  const trees = await worktrees(context.path);
  const branches = [...all.keys()];
  const candidates = branches.filter(branch => branch !== 'main' && !context.open.includes(branch));
  for (let start = 0; start < candidates.length; start += 5) {
    const rows = await Promise.all(candidates.slice(start, start + 5).map(async (branch): Promise<CleanupItem | undefined> => {
      let pr;
      try { pr = await mergedPr(context.run, `${context.owner}/${context.name}`, branch); }
      catch { return { id: id('unknown', branch), action: 'keep', branch, reason: 'could not check its pull request' }; }
      if (!pr) return;
      const worktree = trees.slice(1).find(item => item.branch === branch)?.folder;
      const reason = await keep(context, presence, branch, all.get(branch)!, pr, trees, branches);
      return { id: id(branch, pr.head, worktree), action: reason ? 'keep' : 'remove', reason, branch,
        pr: { number: pr.number, url: pr.url }, worktree, issue: issueOf(branch) !== undefined };
    }));
    items.push(...rows.filter(row => row !== undefined));
  }
  return { items };
}

async function removeBranch(context: CleanupContext, item: CleanupItem) {
  const branch = item.branch!;
  const pr = await mergedPr(context.run, `${context.owner}/${context.name}`, branch);
  if (!pr) return `${branch}: kept, its pull request changed`;
  // The same checks as the list, right before removing: an agent may have started since.
  const presence = await context.sessions();
  const all = await heads(context.path);
  const trees = await worktrees(context.path);
  const worktree = trees.slice(1).find(tree => tree.branch === branch)?.folder;
  if (id(branch, pr.head, worktree) !== item.id) return `${branch}: kept, it changed`;
  const reason = await keep(context, presence, branch, all.get(branch)!, pr, trees, [...all.keys()]);
  if (reason) return `${branch}: kept, ${reason}`;
  const number = issueOf(branch);
  if (number) {
    const result = await context.run(cleanupArgv(Number(number), pr.url, pr.head));
    return `PR #${pr.number}: ${result.exitCode ? 'Cleanup unavailable. Check py-flow and origin.'
      : say(result.stdout) || 'cleaned up'}`;
  }
  if (worktree) {
    const removed = await git(context.path, ['worktree', 'remove', '--', worktree], WRITE);
    if (removed.code) return `${branch}: kept, ${say(removed.stderr)}`;
  }
  const deleted = await git(context.path, ['update-ref', '-d', `refs/heads/${branch}`, pr.head]);
  if (deleted.code) return `${branch}: kept, ${say(deleted.stderr)}`;
  return `${branch}: removed${worktree ? ` with its worktree ${worktree}` : ''}`;
}

async function removeSession(context: CleanupContext, item: CleanupItem) {
  const { short } = item.session!;
  const found = stopped(context, await context.sessions()).find(row => row.short === short);
  if (!found) return `Session ${short}: kept, it is no longer stopped`;
  // Exactly these arguments: claude rm then removes only what is safe.
  const result = await context.run(['claude', 'rm', short]);
  if (!result.exitCode) {
    // The session is gone either way; its row then only stays longer.
    try { await context.removed?.(found.id); }
    catch (error) { console.error('Dashboard dismissed items:', (error as Error).message); }
  }
  return `Session ${short}: ${say(result.stdout || result.stderr) || (result.exitCode ? 'claude rm failed' : 'removed')}`;
}

/** Removes the confirmed items that a new list still offers under the same id. */
export async function cleanupRun(context: CleanupContext, ids: string[]): Promise<CleanupResult> {
  const { items } = await cleanupPlan(context);
  const lines: string[] = [];
  const confirmed = items.filter(item => item.action === 'remove' && ids.includes(item.id));
  // Sessions first: their items are already first in the list.
  for (const item of confirmed) {
    try { lines.push(await (item.session ? removeSession(context, item) : removeBranch(context, item))); }
    catch (error) { lines.push(`${item.branch ?? item.session!.short}: kept, ${say((error as Error).message)}`); }
  }
  if (confirmed.length < ids.length) lines.push(`${ids.length - confirmed.length} changed since the list and were kept`);
  return { lines };
}
