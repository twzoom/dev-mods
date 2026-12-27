import { execFile, spawnSync } from 'node:child_process';
import { mkdir, open, readFile, unlink, link } from 'node:fs/promises';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { moveFile, whenFree } from './atomic.ts';

type Lock = { pid: number; started?: string; port?: number; token?: string };

export function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

const started = (pid: number): [string, string[]] => process.platform === 'win32'
  ? ['powershell.exe', ['-NoProfile', '-Command',
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().Ticks }`]]
  : ['ps', ['-p', String(pid), '-o', 'lstart=']];

function identity(pid: number): string | undefined {
  if (!alive(pid)) return;
  const result = spawnSync(...started(pid), { encoding: 'utf8', windowsHide: true });
  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
}

/** When the process started, which tells it from a later one with the same number. It does not hold up the server.
 * Unlike in the lock, `ps` answers the same whatever the time zone and language are then. */
export const identify = (pid: number) => new Promise<string | undefined>(done => {
  if (!alive(pid)) { done(undefined); return; }
  execFile(...started(pid), { encoding: 'utf8', windowsHide: true, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }, (error, stdout) => done(error ? undefined : stdout.trim() || undefined));
});

function current(lock: Lock): boolean {
  return !!lock.started && identity(lock.pid) === lock.started;
}

async function verify(lock: Lock): Promise<boolean> {
  const challenge = randomBytes(32).toString('hex');
  const expected = createHmac('sha256', lock.token!).update(challenge).digest('hex');
  try {
    const response = await fetch(`http://127.0.0.1:${lock.port}/api/instance?challenge=${challenge}`, {
      signal: AbortSignal.timeout(2000), redirect: 'error',
    });
    const proof = await response.text();
    return response.ok && proof.length === expected.length &&
      timingSafeEqual(Buffer.from(proof), Buffer.from(expected));
  } catch { return false; }
}

function protect(file: string) {
  if (process.platform !== 'win32') return;
  // Replace the DACL entirely. Removing inheritance alone leaves any
  // explicit rules supplied by the machine's default security descriptor.
  const command = [
    '$ErrorActionPreference = "Stop"',
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$acl = New-Object Security.AccessControl.FileSecurity',
    '$acl.SetSecurityDescriptorSddlForm("D:P(A;;FA;;;$sid)", [Security.AccessControl.AccessControlSections]::Access)',
    '[IO.File]::SetAccessControl($env:DASHBOARD_LOCK_FILE, $acl)',
  ].join('; ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], {
    env: { ...process.env, DASHBOARD_LOCK_FILE: file }, encoding: 'utf8', windowsHide: true,
  });
  if (result.status !== 0) throw new Error('Cannot protect dashboard lock');
}

export async function acquire(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'dashboard.lock');
  const started = identity(process.pid);
  if (!started) throw new Error('Cannot determine dashboard process identity');
  const owner = { pid: process.pid, started };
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
    if (await claim(file, owner)) {
      return {
        existing: undefined,
        publish: async (port: number, token: string) => {
          const temporary = join(directory, `lock-${randomUUID()}.tmp`);
          try {
            await writePrivate(temporary, { ...owner, port, token });
            // A start that fails here in the middle of a restart would leave no dashboard.
            await moveFile(temporary, file);
          } finally { await unlink(temporary).catch(() => {}); }
        },
        release: async () => { await whenFree(() => unlink(file)); },
      };
    }
    const existing = await read(file);
    if (existing && current(existing)) {
      if (existing.port && existing.token) {
        if (await verify(existing)) return { existing };
        throw new Error('The running dashboard did not confirm its identity');
      }
    } else if (existing) {
      // Only one contender may remove a dead owner's lock. The guard is tied
      // to that owner, so a subsequent live owner has a different guard.
      const guard = join(directory, `reclaim-${existing.pid}.lock`);
      if (await claim(guard, owner)) {
        try {
          const latest = await read(file);
          if (latest?.pid === existing.pid && latest.started === existing.started && !current(latest)) await unlink(file);
        } finally { await unlink(guard); }
      } else {
        const reclaimer = await read(guard);
        if (reclaimer && !current(reclaimer)) await unlink(guard).catch(() => {});
      }
    }
    await setTimeout(200);
  }
}
