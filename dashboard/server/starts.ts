/** Starts, opens and stops agents. Starting goes through py-flow's launcher, as in gh-status. */
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import { coding, DEFAULTS, fillTemplate, isPluginOff, ownOptions, type CodexThread, type Confirmation,
  type Runner } from '../../plugins/gh-status/hooks/gh.ts';
import { findExecutable, type System } from './agents.ts';
import { folderCommand, open, terminalCommand, windowsTerminal, type Open } from './terminal.ts';
import type { Target } from './sessions.ts';
import type { Repo, SessionAction, SessionHost, StartAction, StartResult, WorkIssue } from '../types.ts';

export type StartRequest = {
  repo: Repo; issue: Pick<WorkIssue, 'number' | 'title' | 'url' | 'labels'>; action: StartAction; host: SessionHost;
  /** One line added to the prompt, such as where a new review is. */
  context?: string;
  /** The owner's pick from an earlier answer's choices. */
  key?: string; choice?: number;
};
export type Reply<T = { message: string }> = { status: number; body: T };
export type AgentRequests = {
  start: (request: StartRequest) => Promise<Reply<StartResult>>;
  act: (host: SessionHost, id: string, action: SessionAction) => Promise<Reply>;
};

const names = { claude: 'Claude', codex: 'Codex' } as const;
const verbs = { work: 'Work', resume: 'Resume' } as const;
const unresolved: Record<string, string> = {
  missing: 'has no model label', removed: 'lost its model label', conflict: 'has more than one model label',
  legacy: 'has an old model label', interrupted: 'has an unfinished model label change',
};
// Pass this through the launcher so the ticket-bound first prompt includes the permission request.
const VERIFY = 'For ticket verification, request approval up front for the exact pr-flow verification command '
  + 'with sandbox_permissions=require_escalated. It needs uv and Python, authenticated GitHub access and a write '
  + 'under .git/py-flow-launches. If permission is denied or verification fails, stop.';

/** `claude agents` takes a moment to list a new agent, so a second click could start another one. */
const SETTLING = 30_000;
const OPENING = 5000;
const execute = promisify(execFile);

type Settings = { pluginConfigs?: unknown; enabledPlugins?: Record<string, unknown> };
async function readSettings(path: string): Promise<Settings> {
  try { return JSON.parse(await readFile(path, 'utf8')) ?? {}; } catch { return {}; }
}

const flowOff = (settings: Settings[]) =>
  isPluginOff('py-flow', Object.assign({}, ...settings.map(item => item.enabledPlugins)));

/** A runner that keeps the command's own last line of error for the page. */
function launcher(folder: string, invoke: (file: string, args: string[], options: object) => Promise<unknown> = execute) {
  const failure = { text: '', slow: false };
  const run: Runner = commandRunner(folder, async (file: string, args: string[], options: object) => {
    try { return await invoke(file, args, options); }
    catch (error) {
      const { stderr, killed } = error as { stderr?: string; killed?: boolean };
      failure.slow = Boolean(killed);
      failure.text = killed ? 'it took too long' : String(stderr ?? '').trim().split(/\r?\n/).pop() ?? '';
      throw error;
    }
  }, 60_000);
  return { run, failure };
}

function explain(line: string, fallback: string) {
  if (/unrecognized arguments|invalid choice/.test(line)) return 'Update py-flow from Tools: starting agents here needs version 0.27';
  return line.replace(/^coding failed: /, '').slice(0, 300) || fallback;
}

export type AgentsOptions = {
  root: string; system: System;
  threads: { start: (thread: CodexThread) => Promise<string>; stop: (id: string) => Promise<void>;
    handOver: (session: { id: string; cwd?: string; transcript?: string; name?: string }) => Promise<unknown>;
    dismiss: (session: { id: string; cwd?: string; transcript?: string; name?: string }) => Promise<unknown> };
  session: (host: SessionHost, id: string) => Target | undefined;
  changed: () => Promise<void>;
  /** The folder of the user's Claude settings. */
  home?: string; now?: () => number;
  invoke?: (file: string, args: string[], options: object) => Promise<unknown>; open?: (command: Open) => Promise<void>;
  terminal?: () => string | undefined;
  available?: (host: string) => void;
};

export class Agents implements AgentRequests {
  private readonly options: AgentsOptions;
  private readonly now: () => number;
  private readonly starting = new Map<string, string | undefined>();
  /** Allow reopening a closed terminal, but debounce double clicks while its window starts. */
  private readonly opened = new Map<string, number>();
  private readonly recent = new Map<string, number>();
  private readonly acting = new Set<string>();
  /** The Claude sessions this run opened in a terminal. Claude tells nothing of an attach, and a stop would end the owner's work. */
  private readonly attached = new Set<string>();

  constructor(options: AgentsOptions) { this.options = options; this.now = options.now ?? Date.now; }

  /** Whether this run opened the session in a terminal. */
  inTerminal(host: SessionHost, id: string) { return host === 'claude' && this.attached.has(id); }

  /** The Codex agents being started, which a stop of the dashboard would end. */
  pending() { return [...this.starting.values()].filter(name => name !== undefined); }

  async start(request: StartRequest): Promise<Reply<StartResult>> {
    const { repo, issue } = request;
    const key = `${repo.folder}#${issue.number}`;
    if (this.starting.has(key) || this.now() - (this.recent.get(key) ?? -SETTLING) < SETTLING) {
      return { status: 409, body: { message: `An agent for #${issue.number} was just started` } };
    }
    this.starting.set(key, request.host === 'codex' ? `${repo.name}-${issue.number}` : undefined);
    try {
      const reply = await this.launch(request);
      if (reply.status === 200) this.recent.set(key, this.now());
      return reply;
    } finally { this.starting.delete(key); }
  }

  /** The user's, the project's and the local settings that Claude reads in a repository. */
  private settings(folder: string) {
    const home = this.options.home ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
    const own = join(this.options.root, folder, '.claude');
    return Promise.all([join(home, 'settings.json'), join(own, 'settings.json'), join(own, 'settings.local.json')].map(readSettings));
  }

  /** Whether an agent starts without a model label, as py-flow is off in the repository. */
  async anyModel(repo: Repo, host: SessionHost) { return host === 'claude' && flowOff(await this.settings(repo.folder)); }

  /** The prompt and workflow of gh-status's buttons. A committed settings file can't set the prompt. */
  private async prompt({ repo, issue, action, host, context }: StartRequest) {
    const more = context ? `Context: ${context}` : '';
    // The other prompts name Claude's own commands.
    if (host === 'codex') return { text: [VERIFY, more].filter(Boolean).join(' '), workflow: undefined };
    const settings = await this.settings(repo.folder);
    const [user, , local] = settings;
    const option = `${action}Prompt` as const;
    const own = ownOptions(local.pluginConfigs)[option];
    const text = fillTemplate(own ?? ownOptions(user.pluginConfigs)[option] ?? DEFAULTS[option],
      { number: issue.number, title: issue.title, url: issue.url, repo: `${repo.owner}/${repo.name}` });
    const workflow = flowOff(settings) ? 'off' as const : own !== undefined ? 'prompt' as const : undefined;
    return { text: text.trim() && [text, more].filter(Boolean).join(' '), workflow, empty: !text.trim() };
  }

  private async launch(request: StartRequest): Promise<Reply<StartResult>> {
    const { repo, issue, action, host } = request;
    const { text, workflow, empty } = await this.prompt(request);
    if (empty) return { status: 409, body: { message: `The ${verbs[action]} prompt is empty: set ${action}Prompt for gh-status` } };
    const { run, failure } = launcher(join(this.options.root, repo.folder), this.options.invoke);
    const slug = `${repo.owner}/${repo.name}`;
    try {
      this.options.available?.(repo.host);
      let pick = { key: request.key ?? '', choice: request.choice ?? 0 };
      if (!request.key) {
        const preview = await coding(run, slug, issue.number, host);
        // Without py-flow in the repo there is no label to resolve. Changed requirements are reassessed by the launcher.
        if (workflow !== 'off' && !preview.ready && preview.status !== 'changed') {
          const why = unresolved[preview.status] ?? 'has no clear model';
          return { status: 409, body: { message: `#${issue.number} ${why}. Choose the model for this start.`, key: preview.key,
            choices: preview.choices.map(({ model, effort }) => ({ model, effort })) } };
        }
        pick = { key: preview.key, choice: 0 };
      }
      const confirm: Confirmation = { action, ...pick, context: text, workflow, background: true };
      this.options.available?.(repo.host);
      const receipt = await coding(run, slug, issue.number, host, confirm);
      if (receipt.thread) {
        try { await this.options.threads.start(receipt.thread); }
        catch (error) { failure.text = (error as Error).message; throw error; }
      }
      void this.options.changed().catch(() => {});
      const warning = receipt.message?.match(/ Status was not set: .*/)?.[0] ?? '';
      return { status: 200, body: { message: receipt.assessment
        ? `Requirements changed: an agent is reassessing #${issue.number}. Click ${verbs[action]} again when it finishes.`
        : `${names[host]} started on #${issue.number} in the background${warning ? `.${warning}` : ''}` } };
    } catch (error) {
      console.error('Dashboard start:', failure.text || (error as Error).message);
      if ((error as Error).message.startsWith('GitHub limit reached')) {
        return { status: 409, body: { message: (error as Error).message } };
      }
      if (failure.slow) {
        // The launcher's own process can outlive the wait.
        this.recent.set(`${repo.folder}#${issue.number}`, this.now());
        return { status: 502, body: { maybe: true,
          message: `#${issue.number} took too long and may still start. Look at the Agents screen first.` } };
      }
      return { status: 502, body: { message:
        `#${issue.number} did not start: ${explain(failure.text, 'check gh, uv and the py-flow plugin')}` } };
    }
  }

  async act(host: SessionHost, id: string, action: SessionAction): Promise<Reply> {
    const target = this.options.session(host, id);
    if (!target?.actions.includes(action)) return { status: 404, body: { message: 'That agent changed. Look at it again.' } };
    const key = `${host}:${id}`;
    if (this.acting.has(key)) return { status: 409, body: { message: 'Still busy with that agent' } };
    this.acting.add(key);
    try { return { status: 200, body: { message: await this[action](host, id, target) } }; }
    catch (error) {
      console.error('Dashboard agent:', (error as Error).message);
      return { status: 502, body: { message: (error as Error).message.slice(0, 300) } };
    } finally { this.acting.delete(key); }
  }

  private program(host: SessionHost) {
    const path = findExecutable(host, this.options.system);
    if (!path) throw new Error(`${names[host]} was not found on PATH`);
    return path;
  }

  private show(command: Open) { return (this.options.open ?? open)(command); }

  private async terminal(host: SessionHost, id: string, target: Target) {
    if (!target.cwd) throw new Error('The folder of that agent is unknown');
    const { platform } = this.options.system;
    const wt = platform === 'win32' ? (this.options.terminal ?? windowsTerminal)() : undefined;
    const command = terminalCommand(platform, target.cwd, this.program(host),
      host === 'claude' ? ['attach', target.short!] : ['resume', '--remote', 'unix://', id], wt);
    if (host === 'codex' && this.now() - (this.opened.get(id) ?? -OPENING) < OPENING) {
      throw new Error('A terminal just opened for that Codex session');
    }
    await this.show(command);
    if (host === 'claude') this.attached.add(id);
    if (host === 'codex') {
      this.opened.set(id, this.now());
      await this.options.threads.handOver({ id, ...target });
    }
    return `Opened ${names[host]} in a terminal`;
  }

  private async stop(host: SessionHost, id: string, target: Target) {
    if (host === 'codex') await this.options.threads.stop(id);
    else {
      const { run, failure } = launcher(this.options.root, this.options.invoke);
      const result = await run(['claude', 'stop', target.short!]);
      if (result.exitCode) throw new Error(`Claude did not stop: ${failure.text || 'no answer'}`);
      await this.options.changed().catch(() => {});
    }
    return `Stopped ${names[host]}`;
  }

  private async transcript(_host: SessionHost, _id: string, target: Target) {
    const folder = dirname(target.transcript!);
    if (!(await stat(folder).catch(() => undefined))?.isDirectory()) throw new Error('The transcript folder is gone');
    await this.show(folderCommand(this.options.system.platform, folder));
    return 'Opened the transcript folder';
  }

  private async dismiss(host: SessionHost, id: string, { cwd, transcript, name }: Target) {
    await this.options.threads.dismiss({ id, cwd, transcript, name });
    return `Dismissed ${names[host]}`;
  }
}
