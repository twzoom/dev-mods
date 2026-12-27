// Git writes on a repo's main checkout: list the changes, commit the ticked files and push without force.
import { execFile, spawn } from 'node:child_process';
import { lstat, mkdtemp, open, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { ChangedFile, Changes, WriteResult } from '../types.ts';

const DIFF = 64 * 1024;
const FILES = 300;
const OUTPUT = 16 * 1024 * 1024;

/** The repository's state forbids the request; the message says why. */
export class Refused extends Error {}

export type GitResult = { code: number; stdout: string; stderr: string; truncated: boolean; expired?: boolean };

/** For what changes the index or a worktree: git killed there leaves its lock or half a folder, and hooks can run a whole test suite. */
export const WRITE = 15 * 60_000;

/** A hook or a remote can leave children behind that hold the pipes open. */
function killTree(pid: number) {
  if (process.platform === 'win32') execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => {});
  else try { process.kill(-pid, 'SIGKILL'); } catch { /* Already gone. */ }
}

/** Unlike gh-status's runner this keeps what git says, which is the reason of a refused commit or push. */
export function git(path: string, args: string[], timeout = 60_000, limit = OUTPUT,
  options?: { objects?: string; localOnly?: boolean }): Promise<GitResult> {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(GH_REPO$|GIT_)/i.test(key)) delete env[key];
  Object.assign(env, { GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' });
  if (options?.objects) env.GIT_OBJECT_DIRECTORY = options.objects;
  if (options?.localOnly) env.GIT_NO_LAZY_FETCH = '1';
  return new Promise(done => {
    const child = spawn('git', ['-c', 'core.fsmonitor=false', '--literal-pathspecs', ...args],
      { cwd: path, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    let size = 0, errors = 0, truncated = false, expired = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (size < limit) out.push(chunk.subarray(0, limit - size));
      size += chunk.length;
      truncated ||= size > limit;
    });
    child.stderr.on('data', (chunk: Buffer) => { if (errors < DIFF) err.push(chunk); errors += chunk.length; });
    const timer = setTimeout(() => {
      expired = true;
      if (child.pid) killTree(child.pid);
      child.stdout.destroy(); child.stderr.destroy();
    }, timeout);
    const finish = (code: number, failure = '') => {
      clearTimeout(timer);
      done({ code: expired ? 1 : code, stdout: Buffer.concat(out).toString('utf8'),
        stderr: expired ? 'git timed out' : failure || Buffer.concat(err).toString('utf8'), truncated, expired });
    };
    child.on('error', error => finish(1, error.message));
    child.on('close', code => finish(code ?? 1));
  });
}

/** Git's own words for the page: no control characters, and not a whole log. */
export const say = (text: string) => text.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n]/gu, ' ').trim()
  .split('\n').slice(0, 10).join('\n').slice(0, 1000);

export async function read(path: string, args: string[]) {
  const result = await git(path, args);
  if (result.code || result.truncated) throw new Refused(say(result.stderr) || `git ${args[0]} failed`);
  return result.stdout;
}

export const isSecret = (path: string) => /^(\.env(\..*)?|.*\.pem|.*\.key|id_.*)$/i.test(basename(path));

/** The head of a main checkout that is on main and follows origin/main; anything else is refused. */
async function mainHead(path: string, folder: string) {
  const branch = (await git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (branch !== 'main') throw new Refused(`${folder} is on ${branch || 'a detached HEAD'}, not main`);
  const upstream = (await git(path, ['rev-parse', '--abbrev-ref', 'main@{upstream}'])).stdout.trim();
  if (upstream !== 'origin/main') throw new Refused(`${folder}: main does not track origin/main`);
  return (await read(path, ['rev-parse', 'HEAD'])).trim();
}

async function counts(path: string) {
  const [ahead, behind] = (await read(path, ['rev-list', '--left-right', '--count', 'HEAD...origin/main']))
    .trim().split(/\s+/).map(Number);
  return { ahead, behind };
}

type Entry = { path: string; state: ChangedFile['state'] };

async function status(path: string): Promise<Entry[]> {
  const output = await read(path, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
  const entries = new Map<string, Entry>();
  for (const record of output.split('\0').filter(Boolean)) {
    const code = record.slice(0, 2), file = record.slice(3);
    if (entries.has(file)) continue;
    entries.set(file, { path: file, state: code === '??' ? 'untracked' : code.includes('D') ? 'deleted'
      : code.includes('A') ? 'added' : 'modified' });
  }
  return [...entries.values()];
}

/** An untracked file as added lines. A symlink shows its target and is never followed. */
async function untracked(file: string) {
  const none = { diff: '', truncated: false, binary: false };
  const info = await lstat(file);
  if (info.isSymbolicLink()) return { ...none, diff: `link to ${await readlink(file)}` };
  if (!info.isFile()) return none;
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(DIFF + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const data = buffer.subarray(0, Math.min(bytesRead, DIFF));
    if (data.includes(0)) return { ...none, binary: true };
    const text = data.toString('utf8').replace(/\n$/, '');
    return { diff: text && text.split('\n').map(line => '+' + line).join('\n'), truncated: bytesRead > DIFF, binary: false };
  } finally { await handle.close(); }
}

async function difference(path: string, entry: Entry): Promise<ChangedFile> {
  const row = { ...entry, secret: isSecret(entry.path) };
  try {
    if (entry.state === 'untracked') return { ...row, ...await untracked(join(path, entry.path)) };
    const result = await git(path, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD', '--', entry.path],
      60_000, DIFF);
    const binary = /^Binary files /m.test(result.stdout);
    return { ...row, diff: binary ? '' : result.stdout, truncated: result.truncated, binary };
  } catch {
    return { ...row, diff: '', truncated: false, binary: false };
  }
}

export async function changes(path: string, folder: string): Promise<Changes> {
  const head = await mainHead(path, folder);
  const entries = await status(path);
  const files: ChangedFile[] = [];
  for (let start = 0; start < Math.min(entries.length, FILES); start += 8) {
    files.push(...await Promise.all(entries.slice(start, Math.min(start + 8, FILES)).map(entry => difference(path, entry))));
  }
  return { head, ...await counts(path), files, more: entries.length - files.length };
}

export type CommitRequest = { head: string; files: string[]; message: string; secrets: string[] };

/** Commits exactly the ticked files; whatever else is staged stays staged. */
export async function commit(path: string, folder: string, request: CommitRequest, timeout = WRITE): Promise<WriteResult> {
  const { head, files, message, secrets } = request;
  if (await mainHead(path, folder) !== head) throw new Refused('main moved since this page showed it. Open Commit again.');
  if (!files.length) throw new Refused('No files are ticked');
  if (!message.trim()) throw new Refused('The commit message is empty');
  const current = new Map((await status(path)).map(entry => [entry.path, entry]));
  for (const file of files) {
    if (!current.has(file)) throw new Refused(`${file} has no changes any more. Open Commit again.`);
    if (isSecret(file) && !secrets.includes(file)) throw new Refused(`${file} may hold a secret and was not confirmed`);
  }
  const temporary = await mkdtemp(join(tmpdir(), 'dashboard-commit-'));
  try {
    const write = async (name: string, text: string) => {
      const file = join(temporary, name);
      await writeFile(file, text, 'utf8');
      return file;
    };
    const from = async (name: string, paths: string[]) =>
      [`--pathspec-from-file=${await write(name, paths.join('\0'))}`, '--pathspec-file-nul'];
    const fresh = files.filter(file => current.get(file)!.state === 'untracked');
    const added = fresh.length ? await from('added', fresh) : undefined;
    if (added) {
      const result = await git(path, ['add', ...added], timeout);
      if (result.code) return { ok: false, message: say(result.stderr) };
    }
    const result = await git(path, ['commit', '--cleanup=verbatim', '-F', await write('message', message), '--only',
      ...await from('files', files)], timeout);
    if (result.expired) {
      return { ok: false, message: `git commit was stopped after ${Math.ceil(timeout / 60_000)} min, probably in a hook. `
        + 'If git now says that index.lock exists, delete .git/index.lock.' };
    }
    if (result.code) {
      if (added) await git(path, ['reset', '-q', ...added], timeout);
      return { ok: false, message: say(result.stderr || result.stdout) || 'git commit failed' };
    }
    const short = (await read(path, ['rev-parse', '--short', 'HEAD'])).trim();
    return { ok: true, message: `Committed ${short} on main` };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/** Brings main to origin/main. It only moves forward, so local commits and changes stay, or refuse it. */
export async function pull(path: string, folder: string): Promise<{ before: string; after: string }> {
  const before = await mainHead(path, folder);
  const pulled = await git(path, ['pull', '--ff-only'], WRITE);
  if (pulled.code) throw new Refused(say(pulled.stderr) || 'git pull failed');
  return { before: before.slice(0, 7), after: (await read(path, ['rev-parse', 'HEAD'])).slice(0, 7) };
}

export async function push(path: string, folder: string, request: { head: string }, timeout = 120_000): Promise<WriteResult> {
  const moved = 'main moved since this page showed it. Check it and push again.';
  if (await mainHead(path, folder) !== request.head) throw new Refused(moved);
  const fetched = await git(path, ['fetch', 'origin', 'main'], timeout);
  if (fetched.code) return { ok: false, message: say(fetched.stderr) || 'git fetch failed' };
  const { ahead, behind } = await counts(path);
  if (!ahead) return { ok: false, message: 'Nothing to push' };
  if (behind) {
    return { ok: false, message: `main has diverged from origin/main (${ahead} local, ${behind} remote commits). `
      + 'Nothing was pushed. Pull or rebase in a terminal.' };
  }
  if (await mainHead(path, folder) !== request.head) throw new Refused(moved);
  // No "+": this can't force, whatever push settings the repo has.
  const pushed = await git(path, ['push', '--no-follow-tags', '--recurse-submodules=no', 'origin',
    'refs/heads/main:refs/heads/main'], timeout);
  if (pushed.code) return { ok: false, message: say(pushed.stderr) || 'git push failed' };
  return { ok: true, message: `Pushed ${ahead} ${ahead === 1 ? 'commit' : 'commits'} to origin/main` };
}
