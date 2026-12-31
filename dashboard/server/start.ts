import { spawn } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cacheSettings, loadSettings, savePlanet, saveSettings } from './settings.ts';
import { cacheStep } from './cache.ts';
import { Dismissed, requestItem, sessionItem } from './dismissed.ts';
import { hidden, withWayOut } from './sessions.ts';
import { discover } from './repos.ts';
import { sampleRepos, samplePlanets, sampleBudgets, sampleSnapshot, sampleActions, sampleSessions,
  sampleAgents, sampleBatch, sampleModels, sampleRemote, sampleSetup, sampleShares, sampleTools, sampleTranscripts, sampleUpdate, sampleUsage, sampleVoice, sampleVoiceState } from './sample.ts';
import { loadBaseline } from './setup.ts';
import { serve } from './http.ts';
import { acquire } from './lock.ts';
import { build } from './build.ts';
import { Refresh, setupReader } from './refresh.ts';
import { pull, Refused } from './git.ts';
import { handOver, supervise, taken, type Handoff } from './supervisor.ts';
import { adapters, detect, liveSystem, updateRunner, type CodexAdapter } from './agents.ts';
import { Agents, type AgentRequests } from './starts.ts';
import { ModelReader } from './models.ts';
import { Threads } from './threads.ts';
import { wordless } from './names.ts';
import { Keeper } from './keep.ts';
import { MergeReady } from './mergeReady.ts';
import { Batches } from './batches.ts';
import { CiFixer } from './ciFix.ts';
import { ConflictFixer } from './conflictFix.ts';
import { AgentStops } from './agentStops.ts';
import { MockupReviews } from './mockups.ts';
import { ReviewFiles, Reviews } from './reviews.ts';
import { sampleReviews } from './sampleReview.ts';
import { Shares } from './shares.ts';
import { Follow } from './transcript.ts';
import { Voice } from './voice.ts';
import { Devices } from './devices.ts';
import { Remote, type Tunnel } from './remote.ts';
import { endLeftover, Tailscale } from './tailscale.ts';
import type { SessionHost } from '../types.ts';
import { pluginStep, publishedReader, Updates } from './updates.ts';
import { tokenReader, UsageReader } from './usage.ts';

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

type Live = { updates: Updates; usage: UsageReader; models?: ModelReader; keeper?: Keeper; mergeReady?: MergeReady; ciFixer?: CiFixer; conflictFixer?: ConflictFixer; agentStops?: AgentStops; batches?: Batches;
  mockups?: MockupReviews; shares?: Shares; reviews?: Reviews; voice?: Voice;
  agents?: AgentRequests & { pending?: () => string[] }; threads?: Threads };

/** Defer updates during a live turn, including when Codex is waiting for an approval. */
export const busyWith = (refresh: Pick<Refresh, 'working'>, threads: Pick<Threads, 'busy'>) => (host: SessionHost) =>
  refresh.working({ host }) || (host === 'codex' && threads.busy());

/** The update job, the usage reader and the agents, which run real commands: only the command line starts them. */
function liveTools(refresh: Refresh, root: string): Live {
  const context = { run: updateRunner(checkout), system: liveSystem() };
  // One list, so limits, updates and agents share the one Codex app-server.
  const list = adapters(checkout);
  const codex = list.find(adapter => adapter.id === 'codex') as CodexAdapter;
  const threads = new Threads(async () => {
    if (updates.updating('codex')) throw new Error('Codex is being updated. Try again in a minute');
    const found = await detect(codex, context);
    if (!found) throw new Error('Codex was not found on PATH');
    return codex.appServer(found);
  }, directory);
  refresh.threads = () => threads.list();
  let usage: UsageReader | undefined;
  let models: ModelReader | undefined;
  const updates = new Updates({
    directory, checkout, context, adapters: list,
    working: busyWith(refresh, threads),
    plugins: pluginStep(checkout, context.run, context.system),
    published: publishedReader(checkout, async () => (await loadSettings(directory, checkout)).enterpriseHosts,
      refresh.github, () => commandRunner(checkout)),
    idle: async () => { await Promise.all([usage?.idle(), models?.idle()]); },
  });
  usage = new UsageReader({
    adapters: list, updates, context: { ...context, run: updateRunner(checkout, 60_000) },
    tokens: tokenReader(checkout, context.system, cwd => updateRunner(cwd, 2 * 60_000)),
  });
  models = new ModelReader({ adapters: list, updates, context: { ...context, run: updateRunner(checkout, 60_000) } });
  void threads.recover(refresh.recordedSessions());
  const shares = new Shares(directory);
  shares.start();
  const agents = new Agents({ root, directory, system: context.system, threads, refuses: (host, choice) => models.refuses(host, choice),
    session: (host, id) => refresh.session(host, id), changed: () => refresh.agentsChanged(),
    shares, available: host => refresh.github.assertAvailable(host), repo: folder => refresh.repo(folder),
    answerClaude: (...answer) => refresh.answerClaude(...answer), look: () => refresh.look() });
  const mockups = new MockupReviews({ github: refresh.github, reply: (host, id, at, text, ends) => agents.reply(host, id, at, text, ends),
    canReply: (repo, number, { host, id, at, ends }) => {
      const session = refresh.knownSession(host, id);
      return session?.repo === repo.folder && session.issue === number && session.phase === 'mockups' && !agents.held(session, at, ends);
    } });
  const mergeReady = refresh.mergeReady = new MergeReady({ ...refresh.source(),
    resolves: (repo, number) => conflictFixer.takes(repo.folder, number) });
  const keeper = refresh.keeper = new Keeper(refresh.source(), (key, number) => mergeReady.queued(key, number));
  // Until the tools are read, Claude may be there.
  const claudeOn = () => { const tool = updates.tool('claude'); return !tool || (tool.on && tool.found !== undefined); };
  const unavailable = (host: SessionHost) => {
    const name = { claude: 'Claude', codex: 'Codex' }[host];
    if (updates.updating(host)) return `${name} is being updated`;
    return updates.state().rows.find(row => row.id === host)?.state === 'on' ? undefined : `${name} is off or was not found yet. See Update`;
  };
  const reviews = new Reviews({ github: refresh.github, store: new ReviewFiles(directory), agents, look: () => refresh.look(), claudeOn, unavailable });
  const batches = new Batches(directory, {
    input: repo => refresh.batchInput(repo), github: refresh.github, look: () => refresh.look(),
    start: request => agents.start(request), startingOn: (folder, number) => agents.startingOn(folder, number),
    claudeOn, unavailable,
    settings: () => loadSettings(directory, checkout), usage,
  });
  const ciFixer = new CiFixer({ refresh, agents, github: refresh.github,
    sessions: () => refresh.source().sessions(true), settings: () => loadSettings(directory, checkout) });
  const conflictFixer = new ConflictFixer({ refresh, agents, github: refresh.github,
    sessions: () => refresh.source().sessions(true), settings: () => loadSettings(directory, checkout),
    wait: host => updates.updating(host) ? `waits for the update of ${host === 'codex' ? 'Codex' : 'Claude'}` : batches.usageWait(host)?.reason });
  const agentStops = new AgentStops({ look: () => refresh.look(), act: (host, id, ready) => agents.act(host, id, 'stop', ready),
    log: refresh.source().log, terminals: () => agents.terminals() });
  const voice = new Voice(directory, async () => (await loadSettings(directory, checkout)).voice);
  return { updates, usage, models, agents, threads, keeper, mergeReady, ciFixer, conflictFixer, agentStops, batches, mockups, shares, reviews, voice };
}

/** Turns remote mode on in the dashboard that already runs, so that its agents go on. Answers what came of it. */
async function turnOn(port: number, token: string): Promise<string> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/remote`, {
      method: 'POST', body: '{"on":true}', headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(60_000), redirect: 'error',
    });
    // One from before remote mode does not know the address.
    if (response.status === 404) return 'The running dashboard can\'t turn phone access on. Stop it and start it again with --tailscale.';
    return (await response.json() as { message: string }).message;
  } catch { return 'The running dashboard did not say whether phone access is on. See Update.'; }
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
      + 'Resume picks up work on an issue later.');
  };
}

type Options = {
  checkout: string; directory: string; browser: (port: number, token: string) => void; build: (web: string, directory: string) => Promise<string | void>;
  tools?: (refresh: Refresh, root: string) => Live;
  /** What publishes the dashboard for paired phones. Only the command line runs Tailscale. */
  tunnel?: (directory: string) => Tunnel; say?: (line: string) => void;
  /** What the dashboard before this one left. */
  handoff?: Handoff;
  /** Starts the next dashboard once this one is closed. Without it, Update all updates the CLIs and their plugins only. */
  next?: (handoff: Handoff) => Promise<void>;
};

const defaults: Options = {
  checkout, directory, browser, build, tools: liveTools, tunnel: folder => new Tailscale({ directory: folder, system: liveSystem() }),
};

export async function launch(args: string[], options: Options = defaults) {
  const { handoff } = options;
  const say = options.say ?? console.log;
  const web = join(options.checkout, 'dashboard', 'web');
  const sample = args.includes('--sample');
  const portIndex = args.indexOf('--port');
  const preview = portIndex >= 0;
  const tailscale = args.includes('--tailscale');
  if (tailscale && (sample || preview)) throw new Error('--tailscale does not go with --sample or --port');
  const port = preview ? Number(args[portIndex + 1]) : 4180;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (preview && !sample)) {
    throw new Error('Use --sample --port PORT for an isolated preview');
  }
  if (args.some((arg, index) => !['--sample', '--port', '--tailscale'].includes(arg) && !(preview && index === portIndex + 1))) {
    throw new Error('Unknown dashboard argument');
  }
  const lock = preview ? undefined : await acquire(options.directory);
  if (lock?.existing) {
    if (tailscale) say(await turnOn(lock.existing.port!, lock.existing.token!));
    options.browser(lock.existing.port!, lock.existing.token!);
    return;
  }
  let refresh: Refresh | undefined;
  let updates: Updates | undefined;
  let usage: UsageReader | undefined;
  let live: Live | undefined;
  let remote: Remote | undefined;
  try {
    // Also with remote mode off, as the route of a crashed dashboard would still be there.
    if (!preview) await endLeftover(options.directory, say);
    const baseline = sample ? await loadBaseline(options.checkout).catch(() => undefined) : undefined;
    const sampleAt = Date.now();
    const samples = sampleSnapshot(sampleAt).map(repo => ({ ...repo, ...baseline
      ? { setup: sampleSetup(repo, baseline) } : { setupError: 'py-flow templates not found' } }));
    const samplePauses = { 'github.com': Date.now() + 15 * 60_000 };
    const page = await options.build(web, options.directory) ?? undefined;
    const settings = sample ? undefined : await loadSettings(options.directory, options.checkout);
    const markCaches = settings && cacheStep(
      async () => cacheSettings(await loadSettings(options.directory, options.checkout)), cacheSettings(settings),
      session => refresh!.session(session.host, session.id)?.transcript);
    if (settings) {
      refresh = new Refresh(settings.root, undefined, undefined, undefined, undefined, undefined,
        setupReader(options.checkout));
      await refresh.start(options.directory);
      live = options.tools?.(refresh, settings.root);
      ({ updates, usage } = live ?? {});
      if (options.tunnel) {
        const devices = new Devices(options.directory);
        await devices.load();
        remote = new Remote({ devices, tunnel: options.tunnel(options.directory), say });
      }
    }
    const mockups = () => {
      if (!live?.mockups) throw new Refused('Agents are off');
      return live.mockups;
    };
    const dismissed = new Dismissed(sample ? undefined : options.directory);
    await dismissed.load();
    const sampled = sampleReviews(Date.now());
    const own = live?.reviews;
    const running = await serve({
      port: handoff?.port ?? port, token: handoff?.token, page, fixed: preview, preview, web: join(web, 'dist'), sample,
      repos: () => settings ? discover(settings) : Promise.resolve(sampleRepos),
      snapshot: refresh ? async repos => {
        await refresh!.reconcile(repos);
        const state = refresh!.state(repos);
        const sessions = await refresh!.sessionList(repos, dismissed);
        await markCaches!(sessions);
        // First, as a merge of the default branch also starts new CI runs.
        await live?.conflictFixer?.scan(state.repos, sessions);
        await live?.ciFixer?.scan(state.repos, sessions);
        void live?.agentStops?.scan(state.repos, sessions);
        // The batches read where the automatic fixes stand.
        const found = await Promise.all(state.repos.map(async repo => ({ ...repo, ciFixes: live?.ciFixer?.state(repo.folder),
          conflictFixes: live?.conflictFixer?.state(repo.folder),
          reviews: await live?.reviews?.state(repo, sessions) })));
        const readings = await usage?.state(repos.map(({ folder }) => ({ folder, path: join(settings!.root, folder) })));
        const scanned = await live?.batches?.scan(found, { sessions, read: refresh!.agentsRead() });
        return { ...state, repos: scanned ?? found, sessions, tools: updates?.state(), voice: await live?.voice?.state(), models: live?.models?.state(),
          usage: readings && { ...readings, startLimits: live?.batches?.limits } };
      } : async () => {
        const usage = sampleUsage();
        const sessions = sampleSessions(sampleAt).map(session => session.phase === 'blocked' && dismissed.since(requestItem(session.id), session.at)
          ? { ...session, phase: 'idle' as const, group: 'review' as const, idleSince: undefined, actions: withWayOut(session.actions!.filter(action => action !== 'dismiss')) } : session)
          .map(session => hidden(session, dismissed) ? { ...session, hidden: true } : session);
        const repos = await Promise.all(samples.map(async repo => ({ ...repo, reviews: await sampled.state(repo, sessions),
          ...repo.batch && { batch: sampleBatch(sampleAt, usage) } })));
        return { repos, budgets: sampleBudgets, pauses: samplePauses, sessions, tools: sampleTools(), usage, voice: sampleVoiceState, models: sampleModels };
      },
      update: sample ? sampleUpdate : updates && (tool => updates!.request(tool)),
      actions: refresh ? {
        merge: async (repo, number, head, untested) => {
          if (!live?.mergeReady) throw new Refused('Merging is off');
          return live.mergeReady.press(repo, number, head, untested);
        },
        mergeReady: async (repo, prs) => {
          if (!live?.mergeReady) throw new Refused('Merge ready is off');
          return prs ? live.mergeReady.start(repo, prs) : live.mergeReady.stop(repo);
        },
        batch: async (repo, request) => {
          if (!live?.batches) throw new Refused('Batches are off');
          if (!request || 'id' in request) return live.batches.stop(repo, request);
          const { numbers, host, auto, preview } = request;
          return preview ? live.batches.preview(repo, numbers) : live.batches.start(repo, numbers, host, auto);
        },
        search: (repo, query) => refresh!.search(repo, query),
        changes: repo => refresh!.changes(repo),
        commit: (repo, request) => refresh!.commit(repo, request),
        push: (repo, request) => refresh!.push(repo, request),
        cleanupPlan: repo => refresh!.cleanupPlan(repo),
        cleanupRun: (repo, ids) => refresh!.cleanupRun(repo, ids, id => dismissed.add(sessionItem({ host: 'claude', id }))),
        mockups: (repo, number) => mockups().latest(repo, number),
        mockupImage: (repo, number, comment, index) => mockups().image(repo, number, comment, index),
        reviewMockups: (repo, number, request) => refresh!.action(repo, () => mockups().review(repo, number, request)),
      } : sampleActions,
      agents: sample ? sampleAgents : live?.agents,
      dismissed,
      shares: sample ? sampleShares : live?.shares,
      reviews: sample ? sampled : own && {
        open: (...request) => own.open(...request), change: (...request) => own.change(...request), resume: (...request) => own.resume(...request),
        send: (repo, ...request) => refresh!.action(repo, () => own.send(repo, ...request)),
      },
      transcripts: refresh ? (host, id, count) => {
        // The page names the session, and only the server knows its file.
        let path = refresh!.session(host, id)?.transcript;
        if (!path) return;
        const follow = new Follow(count);
        return () => follow.next(path = refresh!.session(host, id)?.transcript ?? path!);
      } : sampleTranscripts,
      voice: sample ? sampleVoice : live?.voice,
      remote: sample ? sampleRemote() : remote,
      homeView: settings?.homeView,
      planets: settings ? settings.planets : samplePlanets,
      setPlanet: settings && ((folder, style) => savePlanet(options.directory, options.checkout, folder, style)),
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
    if (tailscale || settings?.remote === 'tailscale' || handoff?.remote) remote?.start();
    let stopping = false;
    /** `leave`: Codex agents go on for the next dashboard, as Claude's always do. */
    const stop = async (leave = false) => {
      if (stopping) return;
      stopping = true;
      // First, so that no phone reaches a dashboard that is stopping.
      await remote?.close();
      live?.voice?.close();
      await Promise.all([live?.mergeReady?.close(), live?.keeper?.close(), live?.batches?.close()]);
      // No new read of limits or models may open the app-server again once the agents are stopped.
      live?.models?.close();
      await usage?.close();
      await (leave ? live?.threads?.leave() : live?.threads?.close());
      await updates?.close();
      live?.shares?.close();
      refresh?.close();
      await running.close();
      await lock?.release?.();
    };
    const { next } = options;
    if (updates && next) updates.own = {
      pull: () => pull(options.checkout, basename(options.checkout)),
      build: () => options.build(web, options.directory),
      waits: () => {
        const merging = live?.mergeReady?.running() ?? [];
        const starting = live?.agents?.pending?.() ?? [];
        return merging.length ? `Merge ready in ${merging.join(', ')}` : starting.length ? `the start of ${starting.join(', ')}`
          : running.writing ? 'a merge, commit or push' : live?.voice?.busy ? 'a dictation' : undefined;
      },
      restart: async () => {
        // The pages should know why they lose the connection. A slow read must not hold it up.
        await Promise.race([running.scan(), setTimeout(5000, undefined, { ref: false })]);
        const left = { port: running.port, token: running.token, remote: (remote?.state().mode ?? 'off') !== 'off' };
        if (stopping) return;
        await stop(true);
        await next(left);
      },
    };
    updates?.start().catch(error => console.error('Dashboard updates:', (error as Error).message));
    // The pages of the dashboard before this one are still open.
    if (!preview && running.port !== handoff?.port) options.browser(running.port, running.token);
    // A signal's name must not count as `leave`.
    return { ...running, close: () => stop(),
      agents: () => [...new Set([...live?.threads?.running().map(thread => wordless(thread.name)) ?? [], ...live?.agents?.pending?.() ?? []])] };
  } catch (error) {
    live?.models?.close();
    await usage?.close();
    await updates?.close();
    live?.shares?.close();
    refresh?.close();
    await lock?.release?.();
    throw error;
  }
}

/** `next` is there when a supervisor can start another dashboard. */
async function run(args: string[], options: Options = defaults) {
  try {
    const running = await launch(args, options);
    if (!running) return;
    process.on('SIGINT', interrupter(running.agents, running.close, text => console.log(text)));
    process.on('SIGTERM', running.close);
    // The terminal window was closed.
    process.on('SIGHUP', running.close);
    if (options.next) {
      // The supervisor is gone or was told to stop. Listening must not keep a stopped dashboard alive.
      process.on('disconnect', running.close);
      process.channel?.unref();
      if (!process.connected) await running.close();
    }
    console.log(`Dashboard listening on http://127.0.0.1:${running.port}`);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (process.send) await run(args, { ...defaults, handoff: await taken(), next: handOver });
  // A preview has nothing to update, and whoever starts one stops that process.
  else if (args.includes('--sample')) await run(args);
  else process.exitCode = await supervise(fileURLToPath(import.meta.url), args);
}
