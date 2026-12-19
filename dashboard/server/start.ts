import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSettings, saveSettings } from './settings.ts';
import { discover } from './repos.ts';
import { sampleRepos, sampleBudgets, sampleSnapshot, sampleActions, sampleSessions,
  sampleAgents, sampleSetup, sampleTools, sampleUpdate } from './sample.ts';
import { loadBaseline } from './setup.ts';
import { serve } from './http.ts';
import { acquire } from './lock.ts';
import { build } from './build.ts';
import { Refresh, setupReader } from './refresh.ts';
import { adapters, detect, liveSystem, updateRunner, type CodexAdapter } from './agents.ts';
import { Agents, type AgentRequests } from './starts.ts';
import { Threads } from './threads.ts';
import type { SessionHost } from '../types.ts';
import { pluginStep, publishedReader, Updates } from './updates.ts';

const checkout = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const directory = join(homedir(), '.dev-mods');

function browser(port: number, token: string) {
  const url = `http://127.0.0.1:${port}/#${token}`;
  const command = process.platform === 'win32' ? 'rundll32.exe' : 'open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', error => console.error('Could not open browser:', error.message));
  child.unref();
}

type Live = { updates: Updates; agents?: AgentRequests & { pending?: () => string[] }; threads?: Threads };

/** Whether an update must wait. It closes the app-server, and a Codex agent that waits for the owner would end with it. */
export const busyWith = (refresh: Pick<Refresh, 'working'>, threads: Pick<Threads, 'busy'>) => (host: SessionHost) =>
  refresh.working({ host }) || (host === 'codex' && threads.busy());

/** The update job and the agents, which run real commands: only the command line starts them. */
function liveTools(refresh: Refresh, root: string): Live {
  const context = { run: updateRunner(checkout), system: liveSystem() };
  const tools = adapters(checkout);
  const codex = tools.find(adapter => adapter.id === 'codex') as CodexAdapter;
  const threads = new Threads(async () => {
    if (updates.updating('codex')) throw new Error('Codex is being updated. Try again in a minute');
    const found = await detect(codex, context);
    if (!found) throw new Error('Codex was not found on PATH');
    return codex.appServer(found);
  }, directory);
  refresh.threads = () => threads.list();
  void threads.recover(refresh.recordedSessions());
  const updates = new Updates({
    directory, checkout, context, adapters: tools,
    working: busyWith(refresh, threads),
    plugins: pluginStep(checkout, context.run, context.system),
    published: publishedReader(checkout, async () => (await loadSettings(directory, checkout)).enterpriseHosts),
  });
  const agents = new Agents({ root, system: context.system, threads,
    session: (host, id) => refresh.session(host, id), changed: () => refresh.agentsChanged() });
  return { updates, agents, threads };
}

const ASK_AGAIN = 10_000;

/** Ctrl+C stops at once, unless that ends Codex agents: then it names them and a second press stops. */
export function interrupter(running: () => string[], stop: () => unknown, say: (text: string) => void, now = Date.now) {
  let asked = -ASK_AGAIN;
  return () => {
    const names = running();
    if (!names.length || now() - asked < ASK_AGAIN) return stop();
    asked = now();
    say(`Codex agents still running: ${names.join(', ')}. Press Ctrl+C again within 10 seconds to stop them. `
      + 'Resume picks their issues up later.');
  };
}

type Options = {
  checkout: string; directory: string; browser: (port: number, token: string) => void; build: typeof build;
  live?: (refresh: Refresh, root: string) => Live;
};

export async function launch(args: string[], options: Options = {
  checkout, directory, browser, build, live: liveTools,
}) {
  const web = join(options.checkout, 'dashboard', 'web');
  const sample = args.includes('--sample');
  const portIndex = args.indexOf('--port');
  const preview = portIndex >= 0;
  const port = preview ? Number(args[portIndex + 1]) : 4180;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (preview && !sample)) {
    throw new Error('Use --sample --port PORT for an isolated preview');
  }
  if (args.some((arg, index) => arg !== '--sample' && arg !== '--port' && !(preview && index === portIndex + 1))) {
    throw new Error('Unknown dashboard argument');
  }
  const lock = preview ? undefined : await acquire(options.directory);
  if (lock?.existing) {
    options.browser(lock.existing.port!, lock.existing.token!);
    return;
  }
  let refresh: Refresh | undefined;
  let updates: Updates | undefined;
  let live: Live | undefined;
  try {
    const baseline = sample ? await loadBaseline(options.checkout).catch(() => undefined) : undefined;
    const samples = sampleSnapshot(Date.now()).map(repo => ({ ...repo, ...baseline
      ? { setup: sampleSetup(repo, baseline) } : { setupError: 'py-flow templates not found' } }));
    await options.build(web, options.directory);
    const settings = sample ? undefined : await loadSettings(options.directory, options.checkout);
    if (settings) {
      refresh = new Refresh(settings.root, undefined, undefined, undefined, undefined, undefined,
        setupReader(options.checkout));
      await refresh.start(options.directory);
      live = options.live?.(refresh, settings.root);
      updates = live?.updates;
    }
    const running = await serve({
      port, fixed: preview, preview, web: join(web, 'dist'), sample,
      repos: () => settings ? discover(settings) : Promise.resolve(sampleRepos),
      snapshot: refresh ? async repos => {
        await refresh!.reconcile(repos);
        return { ...refresh!.state(repos), sessions: await refresh!.sessionList(repos), tools: updates?.state() };
      } : async () => ({ repos: samples, budgets: sampleBudgets, sessions: sampleSessions(), tools: sampleTools() }),
      update: sample ? sampleUpdate : updates && (tool => updates!.request(tool)),
      actions: refresh ? {
        merge: (repo, number) => refresh!.merge(repo, number),
        search: (repo, query) => refresh!.search(repo, query),
      } : sampleActions,
      agents: sample ? sampleAgents : live?.agents,
      homeView: settings?.homeView,
      // Sample mode keeps the choice in memory: previews never write settings.json.
      setHomeView: settings && (async homeView => {
        const current = await loadSettings(options.directory, options.checkout);
        await saveSettings(options.directory, { ...current, homeView }, options.checkout);
      }),
    });
    try {
      await lock?.publish?.(running.port, running.token);
    } catch (error) {
      await running.close();
      throw error;
    }
    updates?.start().catch(error => console.error('Dashboard updates:', (error as Error).message));
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await live?.threads?.close();
      await updates?.close();
      refresh?.close();
      await running.close();
      await lock?.release?.();
    };
    if (!preview) options.browser(running.port, running.token);
    return { ...running, close: stop, 
      agents: () => [...new Set([...live?.threads?.running().map(thread => thread.name) ?? [], ...live?.agents?.pending?.() ?? []])] };
  } catch (error) {
    await updates?.close();
    refresh?.close();
    await lock?.release?.();
    throw error;
  }
}

if (import.meta.main) {
  launch(process.argv.slice(2)).then(running => {
    if (!running) return;
    process.on('SIGINT', interrupter(running.agents, running.close, text => console.log(text)));
    process.on('SIGTERM', running.close);
    // The terminal window was closed.
    process.on('SIGHUP', running.close);
    console.log(`Dashboard listening on http://127.0.0.1:${running.port}`);
  }).catch(error => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}
