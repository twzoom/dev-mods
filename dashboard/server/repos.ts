import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Settings } from './settings.ts';

export type Repo = { folder: string; host: string; owner: string; name: string };

function origin(config: string): string | undefined {
  let inOrigin = false;
  for (const line of config.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      inOrigin = /^\s*\[remote\s+"origin"\]\s*(?:[#;].*)?$/i.test(line);
    } else if (inOrigin) {
      const match = /^\s*url\s*=\s*(.*?)\s*$/i.exec(line);
      if (match) return match[1].replace(/^"(.*)"$/, '$1');
    }
  }
}

export function parseRepo(folder: string, url: string, enterpriseHosts: string[]): Repo | undefined {
  let parsed: URL;
  try {
    const scp = /^(?:[^@/]+@)?([^:/]+):([^/].*)$/.exec(url);
    parsed = new URL(scp && !url.includes('://') ? `ssh://${scp[1]}/${scp[2]}` : url);
  } catch { return; }
  if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) return;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && !host.endsWith('.ghe.com') && !enterpriseHosts.some(item => item.toLowerCase() === host)) return;
  const parts = parsed.pathname.replace(/\.git\/?$/, '').split('/').filter(Boolean);
  if (parts.length !== 2 || !parts.every(part => /^[\w.-]+$/.test(part))) return;
  return { folder, host, owner: parts[0], name: parts[1] };
}

export async function gitDirectories(folder: string) {
  let directory = join(folder, '.git');
  if ((await stat(directory)).isFile()) {
    const link = /^gitdir:\s*(.+)\s*$/i.exec(await readFile(directory, 'utf8'));
    if (!link) throw new Error('Invalid gitdir');
    directory = resolve(folder, link[1].trim());
    try {
      return { head: directory, common: resolve(directory, (await readFile(join(directory, 'commondir'), 'utf8')).trim()) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return { head: directory, common: directory };
}

async function gitConfig(folder: string): Promise<string> {
  return readFile(join((await gitDirectories(folder)).common, 'config'), 'utf8');
}

export async function discover(settings: Settings): Promise<Repo[]> {
  const entries = await readdir(settings.root, { withFileTypes: true });
  const repos: Repo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || settings.ignore.includes(entry.name)) continue;
    try {
      const url = origin(await gitConfig(join(settings.root, entry.name)));
      const repo = url && parseRepo(entry.name, url, settings.enterpriseHosts);
      if (repo) repos.push(repo);
    } catch { /* A sibling may not be a readable Git checkout. */ }
  }
  return repos.sort((a, b) => a.folder.localeCompare(b.folder));
}
