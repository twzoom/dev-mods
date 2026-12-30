/** The Tailscale route to the listener for phones: `tailscale serve` in the foreground, as a child of the dashboard.
 * tailscaled drops such a route when its process ends, and refuses it when anything else has the port. So the owner's own serve
 * configuration can't be overwritten. Never run `serve off`, `serve reset` or `--bg` here. */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { Run } from '../../plugins/gh-status/types/index.d.ts';
import { findExecutable, updateRunner, type System } from './agents.ts';
import { replaceFile } from './atomic.ts';
import { alive, identify } from './lock.ts';
import { HTTPS, Problem, type Tunnel } from './remote.ts';

const PORT = 443;
type Cli = { command: string[]; env?: Record<string, string> };
type Serving = { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>; AllowFunnel?: Record<string, boolean>;
  Foreground?: Record<string, Serving> };
type RouteRecord = { v: 1; port: number; pid?: number; started?: string };

const APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

/** The CLI itself, never a shim that would leave it running when it is ended. */
export function findTailscale(system: System): Cli | undefined {
  if (system.platform === 'win32') {
    const installed = `${system.env.ProgramFiles ?? 'C:\\Program Files'}\\Tailscale\\tailscale.exe`;
    if (system.exists(installed)) return { command: [installed] };
    const found = findExecutable('tailscale', system);
    return found?.toLowerCase().endsWith('.exe') ? { command: [found] } : undefined;
  }
  const found = findExecutable('tailscale', system);
  if (found) return { command: [found] };
  // Without the variable the program in the app bundle can open the app instead.
  if (system.platform === 'darwin' && system.exists(APP)) return { command: [APP], env: { TAILSCALE_BE_CLI: '1' } };
}

const recordFile = (directory: string) => join(directory, 'remote', 'route.json');
const save = (directory: string, record: RouteRecord) => replaceFile(recordFile(directory), JSON.stringify(record));
const forget = (directory: string) => rm(recordFile(directory), { force: true });

/** Ends the process, on a Mac with its group, as the CLI there can be a script that starts it. */
function end(pid: number, signal: NodeJS.Signals = 'SIGTERM') {
  if (process.platform !== 'win32') {
    try { process.kill(-pid, signal); return; } catch { /* It leads no group. */ }
  }
  try { process.kill(pid, signal); } catch { /* It is gone. */ }
}

/** Ends our own child, and never what got its number after it. */
function endChild(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM') {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') child.kill(signal);
  else end(child.pid, signal);
}

/** Ends the route that a crashed dashboard left behind. A process that only has its number is left alone. */
export async function endLeftover(directory: string, say: (line: string) => void = console.log, look = identify) {
  let record: Partial<RouteRecord> | null;
  try { record = JSON.parse(await readFile(recordFile(directory), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') await forget(directory);
    return;
  }
  const { pid, started } = record ?? {};
  if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 && alive(pid)) {
    const found = started && await look(pid);
    if (!found && alive(pid)) {
      // It may be another program by now, so only the owner can tell. The record stays for the next start.
      say(`An earlier dashboard may have left \`tailscale serve\` running as process ${pid}. If that is what it is, end it.`);
      return;
    }
    if (found && found === started) {
      end(pid);
      for (let tries = 0; alive(pid) && tries < 30; tries++) await setTimeout(100);
      if (alive(pid) && await look(pid) === started) end(pid, 'SIGKILL');
    }
  }
  await forget(directory);
}

const firstLine = (text: string) => text.split(/\r?\n/).map(line => line.trim()).find(Boolean)?.slice(0, 200);

type Options = {
  directory: string; system: System; run?: Run; find?: (system: System) => Cli | undefined; identify?: typeof identify;
  /** How long a route may take, and how often it is looked for. */
  patience?: number; every?: number;
};

export class Tailscale implements Tunnel {
  private child: { process: ChildProcess; ended: Promise<void> } | undefined;
  /** Counts the closes, so that an open under way starts nothing after one. */
  private closes = 0;
  private readonly directory: string;
  private readonly system: System;
  private readonly run: Run;
  private readonly find: (system: System) => Cli | undefined;
  private readonly identify: typeof identify;
  private readonly patience: number;
  private readonly every: number;

  constructor({ directory, system, run = updateRunner(directory, 10_000), find = findTailscale, identify: look = identify, patience = 15_000, every = 500 }: Options) {
    this.directory = directory;
    this.system = system;
    this.run = run;
    this.find = find;
    this.identify = look;
    this.patience = patience;
    this.every = every;
  }

  private cli(): Cli {
    const found = this.find(this.system);
    if (!found) throw new Problem('Tailscale was not found. Install it on this machine and sign in.');
    return found;
  }

  async name() {
    const { command, env } = this.cli();
    const result = await this.run([...command, 'status', '--json', '--peers=false'], env);
    let status: { BackendState?: string; Self?: { DNSName?: string } | null; CurrentTailnet?: { MagicDNSEnabled?: boolean } | null } | null = null;
    try { status = JSON.parse(result.stdout); } catch { /* It printed an error instead. */ }
    const state = status?.BackendState;
    if (result.exitCode || !state) throw new Problem('Tailscale is not running on this machine. Start it.');
    if (state === 'NeedsLogin') throw new Problem('Tailscale is not signed in on this machine. Sign in.');
    if (state === 'Stopped') throw new Problem('Tailscale is turned off on this machine. Turn it on.');
    if (state !== 'Running') throw new Problem(`Tailscale is not ready on this machine (${String(state).slice(0, 40)}).`);
    const name = (status?.Self?.DNSName ?? '').replace(/\.$/, '').toLowerCase();
    if (status?.CurrentTailnet?.MagicDNSEnabled === false || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name)) {
      throw new Problem('This machine has no MagicDNS name. Turn on MagicDNS in the Tailscale admin console.');
    }
    return name;
  }

  private async serving({ command, env }: Cli): Promise<Serving> {
    try { return JSON.parse((await this.run([...command, 'serve', 'status', '--json'], env)).stdout) ?? {}; }
    catch { return {}; }
  }

  async open(port: number, name: string, consent: (link: string) => void) {
    const { closes } = this;
    const cli = this.cli();
    const target = `http://127.0.0.1:${port}`;
    // The record names one process only. One that a crash left and that can't be told apart must not drop out of it.
    let left = '';
    await endLeftover(this.directory, line => { left = line; }, this.identify);
    if (left) throw new Problem(left);
    if (closes !== this.closes) throw new Problem('Phone access was stopped.');
    await save(this.directory, { v: 1, port });
    if (closes !== this.closes) throw new Problem('Phone access was stopped.');
    const [file, ...first] = cli.command;
    const child = spawn(file, [...first, 'serve', `--https=${PORT}`, target], {
      env: { ...process.env, ...cli.env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      // The first Ctrl+C may only ask, so on a Mac the terminal must not send it to this child too.
      detached: process.platform !== 'win32',
    });
    let [out, errors, over] = ['', '', false];
    child.stdout.setEncoding('utf8').on('data', text => { out = (out + text).slice(-4096); });
    child.stderr.setEncoding('utf8').on('data', text => { errors = (errors + text).slice(0, 4096); });
    const atExit = () => endChild(child);
    process.on('exit', atExit);
    const ended = new Promise<void>(done => {
      child.once('error', error => { errors ||= error.message; done(); });
      // What it printed last can come after its end.
      child.once('close', () => done());
      child.once('exit', () => { void setTimeout(500).then(done); });
    }).then(async () => {
      over = true;
      process.off('exit', atExit);
      if (this.child?.process === child) this.child = undefined;
      await forget(this.directory).catch(() => {});
    });
    this.child = { process: child, ended };
    if (child.pid) {
      await save(this.directory, { v: 1, port, pid: child.pid });
      const started = over ? undefined : await this.identify(child.pid);
      if (started && !over) await save(this.directory, { v: 1, port, pid: child.pid, started });
      // The child can be gone before its end is reported here. Given a moment, what it said is the reason.
      if (!started && !over) await Promise.race([ended, setTimeout(1000, undefined, { ref: false })]);
      if (over) await forget(this.directory);
      else if (!started && child.exitCode === null && child.signalCode === null) {
        // After a crash nothing could tell this process from another one.
        await this.close();
        throw new Problem('The start time of `tailscale serve` could not be read.');
      }
    }

    const site = `${name}:${PORT}`;
    const until = Date.now() + this.patience;
    let asked = false;
    const allow = () => /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/.exec(`${out}\n${errors}`)?.[0];
    while (!over) {
      const link = allow();
      if (link && !asked) { asked = true; consent(link); }
      const all = await this.serving(cli);
      const own = Object.values(all.Foreground ?? {});
      if ([all, ...own].some(config => config?.AllowFunnel?.[site])) {
        await this.close();
        throw new Problem('Tailscale Funnel is on for port 443 of this machine, which would make the dashboard public. Turn Funnel off first.');
      }
      if (over) break;
      if (own.some(config => config?.Web?.[site]?.Handlers?.['/']?.Proxy === target)) return { ended };
      if (!asked && Date.now() > until) {
        await this.close();
        throw new Problem('tailscale serve did not come up in time.');
      }
      await Promise.race([ended, setTimeout(asked ? this.every * 4 : this.every)]);
    }
    if (/already exists for port|already serving/.test(errors)) {
      throw new Problem('Something else on this machine already uses port 443 of Tailscale. `tailscale serve status` shows it.');
    }
    // In some tailnets it prints the link and does not wait.
    const link = allow();
    if (link) throw new Problem(HTTPS, link);
    throw new Problem(`tailscale serve ended: ${firstLine(errors) ?? firstLine(out) ?? 'it gave no reason'}`);
  }

  async close() {
    this.closes++;
    const { child } = this;
    this.child = undefined;
    if (!child) return;
    endChild(child.process);
    if (await Promise.race([child.ended.then(() => true), setTimeout(3000, false, { ref: false })])) return;
    endChild(child.process, 'SIGKILL');
    await Promise.race([child.ended, setTimeout(1000, undefined, { ref: false })]);
  }
}
