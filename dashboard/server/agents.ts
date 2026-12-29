/** One adapter per agent CLI: find it, its version and how it was installed, update it, read its usage. */
import { execFile, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { AppServer, daemonSocket, type Child } from './codex.ts';
import { agyLimits, claudeLimits, claudeUsage, codexLimits, USAGE_REQUEST } from './limits.ts';
import { claudeModels, codexModels, MODELS_REQUEST } from './models.ts';
import type { InstallMethod, LimitWindow, ModelOption, SessionHost, ToolId } from '../types.ts';

export type Result = { stdout: string; stderr: string; exitCode: number };
/** `env` adds to the runner's own environment, and `input` is all that the command reads. */
export type Run = (command: string[], env?: Record<string, string>, input?: string) => Promise<Result>;
export type System = {
  platform: string; env: Record<string, string | undefined>;
  exists: (path: string) => boolean; realpath: (path: string) => string;
};
export type Found = { path: string; version: string; install: InstallMethod };
export type Context = { run: Run; system: System };
export type Adapter = {
  id: ToolId; name: string; command: string;
  /** The session host whose working sessions put an update off. */
  host?: SessionHost;
  installedPlugins: { args: string[]; parse: (output: string) => Record<string, string> };
  /** Throws one line saying why the update did not happen. */
  update: (found: Found, context: Context) => Promise<void>;
  /** The CLI's usage limits; empty when it reports none. */
  limits?: (found: Found, context: Context) => Promise<LimitWindow[]>;
  /** The models a session can be started with. */
  models?: (found: Found, context: Context) => Promise<ModelOption[]>;
};

export const liveSystem = (): System => ({
  platform: process.platform, env: process.env, exists: existsSync,
  realpath: path => { try { return realpathSync(path); } catch { return path; } },
});

export function findExecutable(name: string, system: System): string | undefined {
  const windows = system.platform === 'win32';
  const path = windows ? win32 : posix;
  const extensions = windows ? ['.exe', '.cmd', '.bat'] : [''];
  const directories = (system.env.PATH ?? system.env.Path ?? '').split(path.delimiter).filter(path.isAbsolute);
  for (const directory of directories) {
    for (const extension of extensions) {
      const file = path.join(directory, name + extension);
      if (system.exists(file)) return file;
    }
  }
}

export const parseVersion = (output: string) => /\d+\.\d+\.\d+(?:-[\w.]+)?/.exec(output)?.[0];

/** Orders two versions; a prerelease comes before its release. */
export function compareVersions(a: string, b: string): number {
  const split = (version: string) => {
    const dash = version.indexOf('-');
    return dash < 0 ? [version, ''] : [version.slice(0, dash), version.slice(dash + 1)];
  };
  const [[first, firstTag], [second, secondTag]] = [split(a), split(b)];
  const numbers = first.localeCompare(second, 'en', { numeric: true });
  if (numbers || firstTag === secondTag) return numbers;
  if (!firstTag || !secondTag) return firstTag ? -1 : 1;
  return firstTag.localeCompare(secondTag, 'en', { numeric: true });
}

export function installMethod(id: ToolId, path: string, system: System): InstallMethod {
  const real = system.realpath(path).replaceAll('\\', '/').toLowerCase();
  if (real.includes('/node_modules/') || (/\.(cmd|bat)$/.test(real) && real.includes('/npm/'))) return 'npm';
  if (real.includes('/cellar/') || real.includes('/caskroom/')) return 'homebrew';
  if (real.includes('/microsoft/winget/')) return 'winget';
  if (id !== 'codex') return 'native';
  return real.includes('/programs/openai/codex/') || real.includes('/.codex/') ? 'standalone' : 'unknown';
}

/** The version and install method of a CLI, or nothing when it is not installed or does not answer. */
export async function detect(adapter: Adapter, { run, system }: Context): Promise<Found | undefined> {
  const path = findExecutable(adapter.command, system);
  if (!path) return;
  const result = await run([path, '--version']);
  const version = result.exitCode ? undefined : parseVersion(result.stdout);
  return version ? { path, version, install: installMethod(adapter.id, path, system) } : undefined;
}

const ELEVATION = /\b(EACCES|EPERM)\b|permission denied|access is denied|administrator|elevat/i;
/** WinGet's exit code when there is nothing newer. */
const NO_UPGRADE = 0x8A15002B;

const shown = ([file, ...args]: string[]) =>
  [file.split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat)$/i, ''), ...args].join(' ');

/** Runs one update command; a failure becomes one line. */
async function step(run: Run, command: string[]) {
  const result = await run(command);
  if (!result.exitCode || result.exitCode >>> 0 === NO_UPGRADE) return result;
  if (ELEVATION.test(result.stdout + result.stderr)) {
    throw new Error(`the update needs elevated rights; run \`${shown(command)}\` yourself`);
  }
  const last = (result.stderr.trim() || result.stdout.trim()).split(/\r?\n/).pop() ?? '';
  throw new Error(`${shown(command)} exited ${result.exitCode}: ${last}`.slice(0, 300));
}

const manager = (name: string, system: System) => {
  const path = findExecutable(name, system);
  if (!path) throw new Error(`${name} was not found on PATH`);
  return path;
};

async function updateCodex(found: Found, { run, system }: Context) {
  if (found.install === 'standalone') await step(run, [found.path, 'update']);
  else if (found.install === 'npm') {
    const npm = manager('npm', system);
    const latest = parseVersion((await step(run, [npm, 'view', '@openai/codex', 'version'])).stdout);
    if (!latest) throw new Error('npm did not report the latest Codex version');
    if (compareVersions(latest, found.version) > 0) await step(run, [npm, 'install', '-g', `@openai/codex@${latest}`]);
  } else if (found.install === 'homebrew') {
    const cask = system.realpath(found.path).toLowerCase().includes('/caskroom/');
    await step(run, [manager('brew', system), 'upgrade', ...cask ? ['--cask'] : [], 'codex']);
  } else if (found.install === 'winget') {
    await step(run, [manager('winget', system), 'upgrade', '--id', 'OpenAI.Codex', '--exact', '--silent',
      '--disable-interactivity', '--accept-source-agreements', '--accept-package-agreements']);
  } else throw new Error(`installed in an unknown way at ${found.path}; update it yourself`);
}

const MARKET = '@claude-mods';

/** The dev-mods plugins of a listing, by name; the oldest of a plugin installed in several scopes. */
function versions(rows: unknown, key: 'id' | 'pluginId' | 'name'): Record<string, string> {
  if (!Array.isArray(rows)) throw new Error('Unexpected plugin list');
  const oldest: Record<string, string> = {};
  for (const row of rows) {
    const id = String(row?.[key] ?? '');
    if (row?.installed === false || (key !== 'name' && !id.endsWith(MARKET))) continue;
    const name = id.replace(MARKET, '');
    const version = String(row.version);
    if (!oldest[name] || compareVersions(version, oldest[name]) < 0) oldest[name] = version;
  }
  return oldest;
}

/** How a command is started: Windows runs `.cmd` shims only through its shell. */
export function commandLine([file, ...args]: string[], platform = process.platform) {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return { file, args, verbatim: false };
  // Every argument is fixed or a checked version, so quoting each one is enough.
  const line = [file, ...args].map(part => `"${part}"`).join(' ');
  return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

const childEnv = () => ({ ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' });

/** The environment without what ties a new agent to the session the dashboard was started from. */
export const agentEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => Object.fromEntries(
  Object.entries(env).filter(([name, value]) =>
    !(name === 'TERM' && value === 'dumb') &&
    !/^(CLAUDE_CODE_|CLAUDE_PROJECT_|CODEX_(THREAD|SESSION|TOOL))|^(CLAUDECODE|CLAUDE_EFFORT|GH_REPO)$/.test(name)));

export const updateRunner = (cwd: string, timeout = 15 * 60_000): Run => (command, env, input) => new Promise(resolve => {
  const { file, args, verbatim } = commandLine(command);
  const child = execFile(file, args, {
    cwd, timeout, env: { ...childEnv(), ...env }, windowsHide: true, maxBuffer: 8 * 1024 * 1024, windowsVerbatimArguments: verbatim,
  }, (error, stdout, stderr) => {
    const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
    const detail = error?.killed ? 'timed out' : stderr || (typeof error?.code === 'string' ? error.message : '');
    resolve({ stdout: String(stdout), stderr: String(detail), exitCode: code });
  });
  // A command that ends without reading its input is no failure of the dashboard.
  child.stdin?.on('error', () => {});
  child.stdin?.end(input);
});

const spawnAppServer = (cwd: string) => (path: string): Child => {
  const { file, args, verbatim } = commandLine([path, 'app-server']);
  return spawn(file, args, {
    cwd, env: agentEnv(childEnv()), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], windowsVerbatimArguments: verbatim,
    detached: process.platform !== 'win32',
  });
};

/** The dashboard and `codex resume --remote unix://` must use the same server.
 * Standalone callers such as hook trust still get a fresh stdio process. */
const connectDaemon = (cwd: string) => async (path: string) => {
  const env = agentEnv(childEnv());
  const start = commandLine([path, 'app-server', 'daemon', 'start']);
  await new Promise<void>((resolve, reject) => {
    execFile(start.file, start.args, { cwd, env, windowsHide: true, timeout: 30_000,
      windowsVerbatimArguments: start.verbatim }, error => {
      if (error) reject(new Error('Could not start the local Codex daemon. Check `codex app-server daemon start`.'));
      else resolve();
    }).stdin?.end();
  });
  const { file, args, verbatim } = commandLine([path, 'app-server', 'proxy']);
  return daemonSocket(spawn(file, args, {
    cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], windowsVerbatimArguments: verbatim,
    detached: process.platform !== 'win32',
  }));
};

/** No prompt, so no tokens; no settings, so no hooks or plugins; and nothing is kept of it. */
const ASK_CLAUDE = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--no-session-persistence', '--strict-mcp-config', '--tools=', '--setting-sources='];

/** Claude's limits from the CLI itself. The request is experimental, so what the status line last saved in `file` stands in for it. */
async function readClaude(found: Found, { run }: Context, file: string, tell: (problem: string) => void): Promise<LimitWindow[]> {
  let problem: Error | undefined;
  try {
    const result = await run([found.path, ...ASK_CLAUDE], undefined, USAGE_REQUEST);
    if (result.exitCode) throw new Error(`claude exited ${result.exitCode} when asked for its limits`);
    const windows = claudeUsage(result.stdout, Date.now());
    if (windows.length) return windows;
  } catch (error) { problem = error as Error; }
  const saved = await claudeLimits(file);
  if (!saved.length && problem) throw problem;
  tell(problem?.message ?? '');
  return saved;
}

export type CodexAdapter = Adapter & { appServer: (found: Pick<Found, 'path'>) => AppServer; close: () => Promise<void> };

type StartServer = (path: string) => Child | ReturnType<typeof daemonSocket>;

export function codexAdapter(start: StartServer = spawnAppServer(process.cwd())): CodexAdapter {
  let client: AppServer | undefined;
  let path = '';
  const adapter: CodexAdapter = {
    id: 'codex', name: 'Codex CLI', command: 'codex', host: 'codex',
    installedPlugins: {
      args: ['plugin', 'list', '--json', '--marketplace', 'claude-mods'],
      parse: output => versions(JSON.parse(output).installed, 'pluginId'),
    },
    appServer(found) {
      path = found.path;
      return client ??= new AppServer(() => start(path));
    },
    close: async () => { await client?.close(); },
    async update(found, context) {
      // Windows locks a running executable.
      await adapter.close();
      await updateCodex(found, context);
    },
    limits: async found => codexLimits(await adapter.appServer(found).request('account/rateLimits/read'), Date.now()),
    models: found => codexModels((method, params) => adapter.appServer(found).request(method, params)),
  };
  return adapter;
}

/** `directory` holds what the status line saves. */
export function adapters(cwd: string, start: StartServer = connectDaemon(cwd),
  directory = join(homedir(), '.dev-mods')): Adapter[] {
  let told = '';
  /** The saved reading hides why the CLI gave none. Each reason is told once. */
  const tell = (problem: string) => {
    if (problem && problem !== told) console.error('Dashboard limits:', problem);
    told = problem;
  };
  return [
    {
      id: 'claude', name: 'Claude Code', command: 'claude', host: 'claude',
      installedPlugins: { args: ['plugin', 'list', '--json'], parse: output => versions(JSON.parse(output), 'id') },
      update: async (found, { run }) => { await step(run, [found.path, 'update']); },
      limits: (found, context) => readClaude(found, context, join(directory, 'limits.json'), tell),
      models: async (found, { run }) => {
        const result = await run([found.path, ...ASK_CLAUDE], undefined, MODELS_REQUEST);
        if (result.exitCode) throw new Error(`claude exited ${result.exitCode} when asked for its models`);
        return claudeModels(result.stdout);
      },
    },
    codexAdapter(start),
    {
      id: 'antigravity', name: 'Antigravity CLI', command: 'agy',
      installedPlugins: { args: ['plugin', 'list', '--json'], parse: output => versions(JSON.parse(output), 'name') },
      update: async (found, { run }) => { await step(run, [found.path, 'update']); },
      limits: async (found, { run }) => {
        // Its background updater opens a console window on Windows. Only the value `true` turns it off.
        const result = await run([found.path, 'usage', '--json'], { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
        if (result.exitCode) throw new Error(`agy usage exited ${result.exitCode}`);
        return agyLimits(result.stdout, Date.now());
      },
    },
  ];
}
