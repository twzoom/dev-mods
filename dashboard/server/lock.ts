import { spawnSync } from 'node:child_process';
import { mkdir, open, readFile, rename, unlink, link } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

type Lock = { pid: number; port?: number; token?: string };

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function protect(file: string) {
  if (process.platform !== 'win32') return;
  const identity = spawnSync('whoami.exe', ['/user'], { encoding: 'utf8' });
  const sid = /S-1-\d+(?:-\d+)+/.exec(identity.stdout ?? '')?.[0];
  if (identity.status !== 0 || !sid) throw new Error('Cannot determine lock owner');
  const result = spawnSync('icacls.exe', [file, '/inheritance:r', '/grant:r', `*${sid}:(F)`], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('Cannot protect dashboard lock');
}

export async function acquire(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'dashboard.lock');
  async function writePrivate(path: string, value: Lock) {
    const handle = await open(path, 'wx', 0o600);
    try {
      protect(path);
      await handle.writeFile(JSON.stringify(value), 'utf8');
    } finally {
      await handle.close();
    }
  }
  async function claim(path: string, value: Lock) {
    const temporary = join(directory, `lock-${randomUUID()}.tmp`);
    try {
      await writePrivate(temporary, value);
      await link(temporary, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
  async function read(path: string): Promise<Lock | undefined> {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
  for (;;) {
    if (await claim(file, { pid: process.pid })) {
      return {
        existing: undefined,
        publish: async (port: number, token: string) => {
          const temporary = join(directory, `lock-${randomUUID()}.tmp`);
          try {
            await writePrivate(temporary, { pid: process.pid, port, token });
            await rename(temporary, file);
          } finally { await unlink(temporary).catch(() => {}); }
        },
        release: async () => { await unlink(file); },
      };
    }
    const existing = await read(file);
    if (existing && alive(existing.pid)) {
      if (existing.port && existing.token) return { existing };
    } else if (existing) {
      // Only one contender may remove a dead owner's lock. The guard is tied
      // to that owner, so a subsequent live owner has a different guard.
      const guard = join(directory, `reclaim-${existing.pid}.lock`);
      if (await claim(guard, { pid: process.pid })) {
        try {
          const current = await read(file);
          if (current?.pid === existing.pid && !alive(current.pid)) await unlink(file);
        } finally { await unlink(guard); }
      } else {
        const reclaimer = await read(guard);
        if (reclaimer && !alive(reclaimer.pid)) await unlink(guard).catch(() => {});
      }
    }
    await setTimeout(200);
  }
}

