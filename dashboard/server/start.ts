import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSettings, saveSettings } from './settings.ts';
import { discover } from './repos.ts';
import { sampleRepos, sampleBudgets, sampleSnapshot, sampleActions, sampleSessions,
  sampleSetup, sampleTools, sampleUpdate } from './sample.ts';
import { loadBaseline } from './setup.ts';
import { serve } from './http.ts';
import { acquire } from './lock.ts';
import { build } from './build.ts';
import { Refresh, setupReader } from './refresh.ts';
import { adapters, liveSystem, updateRunner } from './agents.ts';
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

/** The update job, which runs real commands: only the command line starts it. */
function liveUpdates(refresh: Refresh) {
  const context = { run: updateRunner(checkout), system: liveSystem() };
  return new Updates({
    directory, checkout, context, adapters: adapters(checkout),
    working: host => refresh.working({ host }),
    plugins: pluginStep(checkout, context.run, context.system),
    published: publishedReader(checkout, async () => (await loadSettings(directory, checkout)).enterpriseHosts),
  });
}

type Options = {
  checkout: string; directory: string; browser: (port: number, token: string) => void; build: typeof build;
  updates?: (refresh: Refresh) => Updates;
};

export async function launch(args: string[], options: Options = {
  checkout, directory, browser, build, updates: liveUpdates,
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
      updates = options.updates?.(refresh);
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
      await updates?.close();
      refresh?.close();
      await running.close();
      await lock?.release?.();
    };
    if (!preview) options.browser(running.port, running.token);
    return { ...running, close: stop };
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
    process.on('SIGINT', running.close);
    process.on('SIGTERM', running.close);
    console.log(`Dashboard listening on http://127.0.0.1:${running.port}`);
  }).catch(error => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}
