/** Starts, opens and stops agents. Starting goes through py-flow's launcher, as in gh-status. */
import { execFile } from 'node:child_process';
import { readFile, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import { coding, DEFAULTS, fillTemplate, isPluginOff, ownOptions, session as launchSession, type CodexThread, type Confirmation,
  type Runner, type SessionThread } from '../../plugins/gh-status/hooks/gh.ts';
import { agentEnv, findExecutable, type System } from './agents.ts';
import { replaceFile } from './atomic.ts';
import { isChoice } from './models.ts';
import { folderCommand, joinedBy, listOpen, open, processList, terminalCommand, windowsTerminal, type Joined, type Open } from './terminal.ts';
import { wordless } from './names.ts';
import type { Target } from './sessions.ts';
import { Refused } from './git.ts';
import { hasWork } from '../waits.ts';
import type { Look } from './batches.ts';
import { sharedBlock, startLine, type Shared, type Shares } from './shares.ts';
import type { Blocks } from './asks.ts';
import type { AskAnswer, Repo, Session, SessionAction, SessionChoice, SessionHost, StartAction, StartResult, WorkIssue } from '../types.ts';

export type StartRequest = {
  repo: Repo; issue: Pick<WorkIssue, 'number' | 'title' | 'url' | 'labels'>; action: StartAction; host: SessionHost;
  /** One line added to the prompt, such as where a new review is. */
  context?: string;
  /** The ID of files the owner shares, which take the place of `context`. */
  share?: string;
};
/** A session without an issue. The prompt can be empty, and `share` is the ID of files the owner shares. */
export type SessionStart = { repo: Repo; host: SessionHost; prompt: string; share?: string } & SessionChoice;
export type Reply<T = { message: string }> = { status: number; body: T };
export type AgentRequests = {
  start: (request: StartRequest) => Promise<Reply<StartResult>>;
  startSession: (request: SessionStart) => Promise<Reply<StartResult>>;
  act: (host: SessionHost, id: string, action: SessionAction) => Promise<Reply>;
  /** Answers the question or permission prompt `ask` of a session. */
  answer: (host: SessionHost, id: string, ask: string, answer: AskAnswer) => Promise<Reply>;
  /**
   * Sends the owner's message, or only files, to a session whose turn ended at `at`, which goes on with it. `ends` says that the
   * owner knows of the work this would end.
   */
  reply: (host: SessionHost, id: string, at: number, text: string, ends?: boolean, share?: string) => Promise<Reply>;
};

/** What the running CLIs tell of open terminals. `list`: Claude's own list of agents is open, and any agent can be in it. */
export type Terminals = { on: (host: SessionHost, id: string) => boolean; list: boolean };

const names = { claude: 'Claude', codex: 'Codex' } as const;
const UNREAD = 'Claude\'s agents could not be read. Try again in a moment.';
/** The most a start adds to its prompt. */
const CONTEXT = 300;
const verbs = { work: 'Work', resume: 'Resume' } as const;

/** `claude agents` takes a moment to list a new agent, so a second click could start another one. */
const SETTLING = 30_000;
const OPENING = 5000;
/** The most the list of processes may take. */
const LOOKING = 15_000;
const execute = promisify(execFile);

type Settings = { pluginConfigs?: unknown; enabledPlugins?: Record<string, unknown> };
async function readSettings(path: string): Promise<Settings> {
  try { return JSON.parse(await readFile(path, 'utf8')) ?? {}; } catch { return {}; }
}

const flowOff = (settings: Settings[]) =>
  isPluginOff('py-flow', Object.assign({}, ...settings.map(item => item.enabledPlugins)));

/** A runner in the environment that new agents get, without an inherited login. It keeps the command's own last line of error for the page. */
function launcher(folder: string, invoke: (file: string, args: string[], options: object) => Promise<unknown> = execute) {
  const failure = { text: '', slow: false };
  const run: Runner = commandRunner(folder, async (file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    try { return await invoke(file, args, { ...options, env: agentEnv(options.env) }); }
    catch (error) {
      const { stderr, killed } = error as { stderr?: string; killed?: boolean };
      failure.slow = Boolean(killed);
      failure.text = killed ? 'it took too long' : String(stderr ?? '').trim().split(/\r?\n/).pop() ?? '';
      throw error;
    }
  }, 60_000);
  return { run, failure };
}

function explain(line: string, fallback: string, version = '0.27') {
  if (/unrecognized arguments|invalid choice/.test(line)) return `Update py-flow under Update: starting agents here needs version ${version}`;
  return line.replace(/^(coding|session) failed: /, '').slice(0, 300) || fallback;
}

export type AgentsOptions = {
  root: string; system: System;
  /** Where the dashboard keeps its state. */
  directory: string;
  /** Why the CLI would not take this model or effort. */
  refuses?: (host: SessionHost, choice: SessionChoice) => string | undefined;
  threads: { start: (thread: CodexThread | SessionThread) => Promise<string>; stop: (id: string, closed?: boolean) => Promise<void>;
    handOver: (session: { id: string; cwd?: string; transcript?: string; name?: string }) => Promise<unknown>;
    dismiss: (session: { id: string; cwd?: string; transcript?: string; name?: string }) => Promise<unknown>;
    answer: (id: string, ask: string, answer: AskAnswer, blocks?: Blocks) => Promise<void>; reply: (id: string, text: string) => Promise<void> };
  /** Hands an answer to Claude's hook. */
  answerClaude: (id: string, ask: string, answer: AskAnswer, blocks?: Blocks) => Promise<void>;
  /** The sessions after asking `claude agents` again. */
  look: () => Promise<Look>;
  session: (host: SessionHost, id: string) => Target | undefined;
  changed: () => Promise<void>;
  /** The folder of the user's Claude settings. */
  home?: string; now?: () => number;
  invoke?: (file: string, args: string[], options: object) => Promise<unknown>; open?: (command: Open) => Promise<void>;
  terminal?: () => string | undefined;
  /** The command lines of the CLIs that run, or nothing when they can't be read. */
  processes?: () => Promise<string[] | undefined>;
  available?: (host: string) => void;
  /** The repository in a folder. */
  repo?: (folder: string) => Repo | undefined;
  /** Absent, no files can be shared. */
  shares?: Pick<Shares, 'use'>;
};

export class Agents implements AgentRequests {
  private readonly options: AgentsOptions;
  private readonly now: () => number;
  private readonly starting = new Map<string, string | undefined>();
  /** Allow reopening a closed terminal, but debounce double clicks while its window starts. */
  private readonly opened = new Map<string, number>();
  private readonly recent = new Map<string, number>();
  private readonly acting = new Set<string>();

  constructor(options: AgentsOptions) { this.options = options; this.now = options.now ?? Date.now; }

  /** The command lines in which a terminal on a session shows, as neither CLI tells of one. */
  private async processes(): Promise<string[] | undefined> {
    if (this.options.processes) return this.options.processes();
    const command = processList(this.options.system.platform);
    if (!command) return;
    const { stdout, exitCode } = await commandRunner(this.options.root, execute, LOOKING)(command);
    return exitCode ? undefined : stdout.split(/\r?\n/).filter(Boolean);
  }

  /** Tells which sessions are open in a terminal now, or nothing when that can't be read. */
  async terminals(): Promise<Terminals | undefined> {
    const lines = await this.processes();
    return lines && { on: (host, id) => joinedBy(lines, this.joined(host, id)), list: listOpen(lines) };
  }

  private joined(host: SessionHost, id: string): Joined {
    const target = this.options.session(host, id);
    return { host, id, short: target?.short, name: target?.name };
  }

  /** The Codex agents being started, which a stop of the dashboard would end. The console shows them. */
  pending() { return [...this.starting.values()].filter(name => name !== undefined).map(name => wordless(name)); }

  /** Whether an agent is being started on the issue, or was so recently that it may not be listed yet. */
  startingOn(folder: string, number: number) {
    const key = `${folder}#${number}`;
    return this.starting.has(key) || this.now() - (this.recent.get(key) ?? -SETTLING) < SETTLING;
  }

  /** Runs a send with the files it names, which count as sent unless it is refused. */
  private async sharing<T extends { message: string }>(ids: string[], run: (shared: Map<string, Shared>) => Promise<Reply<T>>) {
    if (!ids.length) return run(new Map());
    if (!this.options.shares) return { status: 409, body: { message: 'Files can\'t be shared here' } } as Reply<T>;
    return await this.options.shares.use(ids, run) as Reply<T>;
  }

  async start({ share, ...request }: StartRequest): Promise<Reply<StartResult>> {
    if (!share) return this.begin(request);
    return this.sharing([share], async shared => {
      const context = startLine(shared.get(share)!);
      if (context.length > CONTEXT) return { status: 409, body: { message: 'The path of the shared files is too long for a start. Send them as a reply.' } };
      return this.begin({ ...request, context });
    });
  }

  private async begin(request: StartRequest): Promise<Reply<StartResult>> {
    const { repo, issue } = request;
    const key = `${repo.folder}#${issue.number}`;
    if (this.startingOn(repo.folder, issue.number)) {
      return { status: 409, body: { message: `An agent for #${issue.number} was just started` } };
    }
    this.starting.set(key, request.host === 'codex' ? `${repo.name}-${issue.number}` : undefined);
    try {
      const reply = await this.launch(request);
      if (reply.status === 200) this.recent.set(key, this.now());
      return reply;
    } finally { this.starting.delete(key); }
  }

  startSession({ repo, host, prompt, share, model, effort }: SessionStart): Promise<Reply<StartResult>> {
    return this.sharing(share ? [share] : [], async shared => {
      const { status, body } = await this.beginSession(repo, host, prompt, { model, effort }, share && sharedBlock(shared.get(share)!));
      return { status, body };
    });
  }

  /** What an empty session was started with. Its first message starts a new one, also after a restart of the dashboard. */
  private choiceFile(host: SessionHost, id: string) { return join(this.options.directory, 'choices', `${host}-${id}.json`); }

  private async savedChoice(host: SessionHost, id: string): Promise<SessionChoice> {
    try {
      const { v, model, effort } = JSON.parse(await readFile(this.choiceFile(host, id), 'utf8'));
      if (v === 1 && isChoice({ model, effort })) return { model, effort };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    }
    throw new Refused('The model chosen for that session could not be read. Start a new session instead.');
  }

  /** Starts a session without an issue in the main checkout, one at a time per repository, so that a double click starts only one. */
  private async beginSession(repo: Repo, host: SessionHost, prompt: string, choice: SessionChoice, files = ''): Promise<Reply<StartResult> & { id?: string }> {
    const refusal = this.options.refuses?.(host, choice);
    if (refusal) return { status: 409, body: { message: refusal } };
    const chosen = Boolean(choice.model || choice.effort);
    const key = `${repo.folder} session`;
    if (this.starting.has(key)) return { status: 409, body: { message: `A session is just being started in ${repo.folder}. Try again in a moment.` } };
    this.starting.set(key, host === 'codex' ? `a new session in ${repo.folder}` : undefined);
    const { run, failure } = launcher(join(this.options.root, repo.folder), this.options.invoke);
    try {
      const { thread, session } = await launchSession(run, `${repo.owner}/${repo.name}`, host, prompt, files, choice);
      let id = session;
      if (thread) {
        try { id = await this.options.threads.start(thread); }
        catch (error) { failure.text = (error as Error).message; throw error; }
      }
      const empty = !prompt.trim() && !files;
      let warning = '';
      if (empty && chosen) {
        // The session runs, so this is no failed start.
        try { await replaceFile(this.choiceFile(host, id!), JSON.stringify({ v: 1, ...choice })); }
        catch (error) {
          console.error('Dashboard session choice:', (error as Error).message);
          warning = '. Its model and effort could not be saved, so that message will use the defaults';
        }
      }
      void this.options.changed().catch(() => {});
      return { status: 200, id, body: { message: `${names[host]} started in ${repo.folder}${empty ? ` and waits for your first message${warning}` : ''}` } };
    } catch (error) {
      console.error('Dashboard session start:', failure.text || (error as Error).message);
      if (failure.slow) return { status: 502, body: { maybe: true, message: `The session in ${repo.folder} took too long and may still start. Look at the Agents tab first.` } };
      return { status: 502, body: { message: `The session in ${repo.folder} did not start: ${explain(failure.text, 'check uv and the py-flow plugin', chosen ? '0.37' : '0.36')}` } };
    } finally { this.starting.delete(key); }
  }

  /**
   * The first message of a session without a turn. Claude keeps nothing of such a session, so nothing can go on in it: a new one
   * starts with the message, and the empty one is stopped.
   */
  private async replace({ host, id, repo: folder }: Session, text: string, files?: string) {
    const repo = this.options.repo?.(folder ?? '');
    const target = this.options.session(host, id);
    if (!repo || !target) throw new Refused('That agent changed. Look at it again.');
    const choice = await this.savedChoice(host, host === 'claude' ? target.short! : id);
    const open = await this.hasTerminal(host, id);
    const { status, body, id: next } = await this.beginSession(repo, host, text, choice, files);
    if (status !== 200) throw status === 409 ? new Refused(body.message) : new Error(body.message);
    try { await this.stop(host, id, target); }
    catch (error) {
      console.error('Dashboard agent:', (error as Error).message);
      return `${body.message}. The empty session could not be stopped.`;
    }
    return body.message + await this.reopen(open, next, join(this.options.root, repo.folder));
  }

  /** The user's, the project's and the local settings that Claude reads in a repository. */
  private settings(folder: string) {
    const home = this.options.home ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
    const own = join(this.options.root, folder, '.claude');
    return Promise.all([join(home, 'settings.json'), join(own, 'settings.json'), join(own, 'settings.local.json')].map(readSettings));
  }

  /** The prompt and workflow of gh-status's buttons. A committed settings file can't set the prompt. */
  private async prompt({ repo, issue, action, host, context }: StartRequest) {
    const more = context ? `Context: ${context}` : '';
    // The other prompts name Claude's own commands.
    if (host === 'codex') return { text: more, workflow: undefined };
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
      const preview = await coding(run, slug, issue.number, host);
      // The first choice is the label's model, or the default one without a clear label.
      const confirm: Confirmation = { action, key: preview.key, choice: 0, context: text, workflow, background: true };
      this.options.available?.(repo.host);
      const receipt = await coding(run, slug, issue.number, host, confirm);
      if (receipt.thread) {
        try { await this.options.threads.start(receipt.thread); }
        catch (error) { failure.text = (error as Error).message; throw error; }
      }
      void this.options.changed().catch(() => {});
      const warning = receipt.message?.match(/ Status was not set: .*/)?.[0] ?? '';
      return { status: 200, body: { message: `${names[host]} started on #${issue.number} in the background${warning ? `.${warning}` : ''}` } };
    } catch (error) {
      console.error('Dashboard start:', failure.text || (error as Error).message);
      if ((error as Error).message.startsWith('GitHub limit reached')) {
        return { status: 409, body: { message: (error as Error).message } };
      }
      if (failure.slow) {
        // The launcher's own process can outlive the wait.
        this.recent.set(`${repo.folder}#${issue.number}`, this.now());
        return { status: 502, body: { maybe: true,
          message: `#${issue.number} took too long and may still start. Look at the Agents tab first.` } };
      }
      return { status: 502, body: { message:
        `#${issue.number} did not start: ${explain(failure.text, 'check gh, uv and the py-flow plugin')}` } };
    }
  }

  /** `ready` decides at the last moment, when no message can come in between. */
  async act(host: SessionHost, id: string, action: SessionAction, ready?: () => Promise<boolean>): Promise<Reply> {
    const target = this.options.session(host, id);
    if (!target?.actions.includes(action)) return { status: 404, body: { message: 'That agent changed. Look at it again.' } };
    const key = `${host}:${id}`;
    if (this.acting.has(key)) return { status: 409, body: { message: 'Still busy with that agent' } };
    this.acting.add(key);
    try {
      if (ready && !await ready()) return { status: 409, body: { message: 'That agent went on. Look at it again.' } };
      return { status: 200, body: { message: await this[action](host, id, target) } };
    }
    catch (error) {
      console.error('Dashboard agent:', (error as Error).message);
      return { status: 502, body: { message: (error as Error).message.slice(0, 300) } };
    } finally { this.acting.delete(key); }
  }

  /** Runs one request on a session at a time; what forbids it is answered with its reason. */
  private async alone(host: SessionHost, id: string, run: () => Promise<string>): Promise<Reply> {
    const key = `${host}:${id}`;
    if (this.acting.has(key)) return { status: 409, body: { message: 'Still busy with that agent' } };
    this.acting.add(key);
    try { return { status: 200, body: { message: await run() } }; }
    catch (error) {
      const message = (error as Error).message.slice(0, 300);
      if (error instanceof Refused) return { status: 409, body: { message } };
      console.error('Dashboard agent:', message);
      return { status: 502, body: { message } };
    } finally { this.acting.delete(key); }
  }

  answer(host: SessionHost, id: string, ask: string, answer: AskAnswer) {
    const shares = Object.entries('answers' in answer && answer.shares || {});
    return this.sharing(shares.map(([, share]) => share), shared => this.alone(host, id, async () => {
      const blocks: Blocks | undefined = shares.length
        ? new Map(shares.map(([question, share]) => [question, sharedBlock(shared.get(share)!)])) : undefined;
      if (host === 'codex') await this.options.threads.answer(id, ask, answer, blocks);
      else {
        // A terminal can have answered since the last scan. The look closes such a prompt, so that its hook gets nothing.
        if (!(await this.options.look()).read) throw new Refused(UNREAD);
        await this.options.answerClaude(id, ask, answer, blocks);
      }
      return 'answers' in answer ? `Answered ${names[host]}` : answer.allow ? `Allowed ${names[host]} once` : `Denied ${names[host]}`;
    }));
  }

  /**
   * Why the owner's message can't go to this session now. `at` is when its turn ended, as the page showed it, and `ends` says
   * that the owner knows of the work this would end. Codex goes on beside its own.
   */
  held(session: Session | undefined, at: number, ends = false): string | undefined {
    if (!session) return 'That agent is gone. Look at it again.';
    if (!session.replies || session.at !== at) return 'That agent went on since this page showed it. Look at it again.';
    if (session.host === 'claude' && !ends && hasWork(session)) {
      const kind = session.waits?.on?.kind;
      return `That agent still waits on ${kind === 'subagent' ? 'a subagent' : kind === 'command' ? 'a background command' : 'its own work'}, which this would end. Look at it again.`;
    }
  }

  reply(host: SessionHost, id: string, at: number, words: string, ends = false, share?: string) {
    return this.sharing(share ? [share] : [], shared => this.alone(host, id, async () => {
      const text = [words, share && sharedBlock(shared.get(share)!)].filter(Boolean).join('\n\n');
      const { read, sessions } = await this.options.look();
      const session = sessions.find(item => item.host === host && item.id === id);
      if (host === 'claude' && !read) throw new Refused(UNREAD);
      const held = this.held(session, at, ends);
      if (held) throw new Refused(held);
      if (session!.blank) return this.replace(session!, words, share && sharedBlock(shared.get(share)!));
      const { repo, issue } = session!;
      const key = repo && issue ? `${repo}#${issue}` : `${host}:${id}`;
      const other = repo && issue && sessions.some(item => item !== session && item.repo === repo && item.issue === issue
        && !item.limited && item.state !== 'ended');
      if (other || this.startingOn(repo ?? '', issue ?? 0)) throw new Refused(`Another agent works on #${issue}.`);
      // No agent may start on the issue between the end of this one's process and its next turn.
      this.starting.set(key, host === 'codex' ? session!.name : undefined);
      let more = '';
      try {
        // A terminal on a Codex thread shows the turn by itself.
        if (host === 'codex') await this.options.threads.reply(id, text);
        else more = await this.goOn(session!, text);
      } finally { this.starting.delete(key); }
      return `${names[host]} goes on${issue ? ` with #${issue}` : ''}${more}`;
    }));
  }

  /** Nothing when it can't be told. */
  private async hasTerminal(host: SessionHost, id: string) { return (await this.terminals())?.on(host, id); }

  /** Opens the terminal again that a stop closed. The message arrived, so a failure is only told. */
  private async reopen(open: boolean | undefined, short: string | undefined, folder: string) {
    if (open === undefined) return '. If a terminal was open on it, it has closed';
    if (!open || !short) return '';
    try { await this.window('claude', ['attach', short], folder); return ''; }
    catch (error) {
      console.error('Dashboard agent:', (error as Error).message);
      return '. Its terminal closed and could not be opened again';
    }
  }

  /**
   * The session's next turn. Claude Code takes a message only for a session without a process, else it starts a copy. The stop
   * closes a terminal on it, which is opened again.
   */
  private async goOn({ id, state, repo }: Session, text: string): Promise<string> {
    const target = this.options.session('claude', id);
    if (!target?.short) throw new Refused('That agent changed. Look at it again.');
    const home = join(this.options.root, repo ?? '');
    const folder = target.cwd && (await stat(target.cwd).catch(() => undefined))?.isDirectory() ? target.cwd : home;
    const { run, failure } = launcher(folder, this.options.invoke);
    const stop = (short: string) => run(['claude', 'stop', short]);
    // Without a process there is no terminal on it.
    const open = state !== 'ended' && await this.hasTerminal('claude', id);
    try {
      if (state !== 'ended' && (await stop(target.short)).exitCode) throw new Error(`Claude did not take the message: ${failure.text || 'no answer'}`);
      const result = await run(['claude', '--bg', '--resume', id, '--', text]);
      if (result.exitCode) {
        throw new Error(failure.slow ? 'Claude took too long and may still go on. Look at the agent first.'
          : `Claude did not go on: ${failure.text || 'no answer'}. Its session is kept, so try again.`);
      }
      const short = /backgrounded\W+([a-f0-9]{8})\b/.exec(stripVTControlCharacters(result.stdout))?.[1];
      if (!short) throw new Error('Claude did not say whether it went on. Look at the agent first.');
      if (short !== target.short) {
        const stopped = !(await stop(short)).exitCode;
        throw new Error(stopped ? 'The agent was still running, so Claude started a copy. The copy was stopped; try again.'
          : `The agent was still running, so Claude started a copy that did not stop. Run claude stop ${short}.`);
      }
      return await this.reopen(open, short, folder);
    } finally { await this.options.changed().catch(() => {}); }
  }

  private program(host: SessionHost) {
    const path = findExecutable(host, this.options.system);
    if (!path) throw new Error(`${names[host]} was not found on PATH`);
    return path;
  }

  private show(command: Open) { return (this.options.open ?? open)(command); }

  /** Opens a terminal window that runs the CLI with `args`. */
  private window(host: SessionHost, args: string[], folder: string) {
    const { platform } = this.options.system;
    const wt = platform === 'win32' ? (this.options.terminal ?? windowsTerminal)() : undefined;
    return this.show(terminalCommand(platform, folder, this.program(host), args, wt));
  }

  private async terminal(host: SessionHost, id: string, target: Target) {
    if (!target.cwd) throw new Error('The folder of that agent is unknown');
    if (host === 'codex' && this.now() - (this.opened.get(id) ?? -OPENING) < OPENING) {
      throw new Error('A terminal just opened for that Codex session');
    }
    await this.window(host, host === 'claude' ? ['attach', target.short!] : ['resume', '--remote', 'unix://', id], target.cwd);
    if (host === 'codex') {
      this.opened.set(id, this.now());
      await this.options.threads.handOver({ id, ...target });
    }
    return `Opened ${names[host]} in a terminal`;
  }

  private async stop(host: SessionHost, id: string, target: Target) {
    if (host === 'codex') await this.options.threads.stop(id, await this.hasTerminal(host, id) === false);
    else {
      const { run, failure } = launcher(this.options.root, this.options.invoke);
      const result = await run(['claude', 'stop', target.short!]);
      if (result.exitCode) throw new Error(`Claude did not stop: ${failure.text || 'no answer'}`);
      await this.options.changed().catch(() => {});
    }
    // A file that stays is never read again.
    await rm(this.choiceFile(host, host === 'claude' ? target.short! : id), { force: true }).catch(() => {});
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
