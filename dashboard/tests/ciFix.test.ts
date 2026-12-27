import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { CiFixer, ciContext } from '../server/ciFix.ts';
import { CiLog } from '../server/ciLog.ts';
import { sampleSnapshot } from '../server/sample.ts';
import { defaults, type Settings } from '../server/settings.ts';
import type { StartRequest, StartResult } from '../server/starts.ts';
import type { CiStart, Session } from '../types.ts';
import { waitingAgent } from './waiting.ts';

const NOW = Date.UTC(2030, 0, 1);

async function fixture(t: import('node:test').TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-ci-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const garden = sampleSnapshot(NOW)[1];
  delete garden.ciFixes;
  const state = {
    now: NOW, unfinished: 0, conclusion: 'failure', sessions: [] as Session[], starts: [] as StartRequest[], working: false,
    pull: { open: true, head: 'sample-10', base: 'main', fork: false, labels: [] as string[], commit: undefined },
    reply: { status: 200, body: { message: 'started' } as StartResult },
    settings: { ...defaults(directory), agents: { claude: { enabled: true } } } as Settings,
  };
  const fixer = () => {
    const log = new CiLog(directory);
    return new CiFixer({
      refresh: { ciStarts: repo => log.read(repo), recordCiStart: (repo, line) => log.add(repo, line) },
      agents: { start: async request => { state.starts.push(request); return state.reply; } },
      github: {
        pausedUntil: () => undefined, pull: async () => state.pull,
        headRuns: async () => ({ total: 1, unfinished: state.unfinished, failed: 1,
          failures: [{ id: 77, workflow: 'Tests', url: 'https://github.com/example/garden/actions/runs/77',
            conclusion: state.conclusion }] }),
      },
      sessions: async () => ({ stopped: [], fresh: true,
        places: state.working ? [{ cwds: [], repo: 'garden', issue: 7, busy: true, working: true }] : [] }),
      settings: async () => state.settings, now: () => state.now,
    });
  };
  /** Scans until the background reads and starts have settled. */
  const settle = async (ci: CiFixer) => {
    for (let index = 0; index < 4; index++) {
      await ci.scan([garden], state.sessions);
      await setTimeout(20);
    }
    return ci.state('garden')![0];
  };
  const push = (head: string) => {
    garden.prs!.find(pr => pr.number === 10)!.head = head;
    state.pull = { ...state.pull, head };
    garden.fetchedAt = state.now += 10 * 60_000;
  };
  return { directory, garden, state, fixer, settle, push };
}

const session = (state: Session['state'], host: Session['host'] = 'claude', more: Partial<Session> = {}): Session =>
  ({ host, id: state + host, state, group: 'working', last: state, at: NOW, repo: 'garden', issue: 7, limited: false, ...more });

test('starts Resume once for a failed head run with the workflow and run in the context', async t => {
  const { directory, state, fixer, settle } = await fixture(t);
  state.sessions = [session('finished', 'codex')];
  const fix = await settle(fixer());
  assert.equal(state.starts.length, 1);
  const [{ action, host, issue, context }] = state.starts;
  assert.deepEqual([action, host, issue.number], ['resume', 'codex', 7]);
  assert.equal(context, 'CI failed on PR #10 at sample-: workflow "Tests", run 77 '
    + 'https://github.com/example/garden/actions/runs/77. Fix it and update the PR.');
  assert.deepEqual([fix.stage, fix.attempts], ['starting', 1]);
  const line = JSON.parse(await readFile(join(directory, 'ci', 'github.com', 'example', 'garden.jsonl'), 'utf8'));
  assert.deepEqual(line, { v: 1, at: NOW, repo: 'github.com/example/garden', pr: 10, head: 'sample-10', run: 77, issue: 7, host: 'codex' });
});

test('the context stays one line of at most 300 characters', () => {
  const run = { id: 12345678901, workflow: 'a "b"\n'.repeat(100), url: 'https://github.com/' + 'x'.repeat(200) };
  const context = ciContext(10, 'f'.repeat(40), run);
  assert.match(context, /^[^\p{Cc}\u2028\u2029]{1,300}$/u);
  assert.match(context, /run 12345678901\. Fix it and update the PR\.$/);
});

test('ci starts survive a restart, past a torn line', async t => {
  const { directory, garden } = await fixture(t);
  const line: CiStart = { v: 1, at: 1, repo: 'github.com/example/garden', pr: 10, head: 'a', run: 2, issue: 7, host: 'claude' };
  await new CiLog(directory).add(garden, line);
  await appendFile(join(directory, 'ci', 'github.com', 'example', 'garden.jsonl'), '{"v":1,', 'utf8');
  const next = new CiLog(directory);
  assert.deepEqual(await next.read(garden), [line]);
  await next.add(garden, { ...line, head: 'b' });
  assert.deepEqual((await new CiLog(directory).read(garden)).map(item => item.head), ['a', 'b']);
});

test('no second start for the same head, also after a restart', async t => {
  const { state, fixer, settle } = await fixture(t);
  await settle(fixer());
  state.now += 10 * 60_000;
  const fix = await settle(fixer());
  assert.equal(state.starts.length, 1);
  assert.equal(fix.stage, 'used');
  state.sessions = [session('working')];
  assert.equal((await settle(fixer())).stage, 'fixing');
});

test('stops at the attempts cap', async t => {
  const { state, fixer, settle, push } = await fixture(t);
  const ci = fixer();
  await settle(ci);
  push('second');
  await settle(ci);
  push('third');
  const fix = await settle(ci);
  assert.equal(state.starts.length, 2);
  assert.deepEqual([fix.stage, fix.attempts, fix.limit], ['out', 2, 2]);
});

test('waits while the agent works or waits, or a run on the head is pending', async t => {
  const { garden, state, fixer, settle } = await fixture(t);
  const ci = fixer();
  for (const busy of [session('working'), session('waiting'), session('finished', 'claude', { phase: 'code-review' })]) {
    state.sessions = [busy];
    assert.equal((await settle(ci)).stage, 'held');
  }
  state.sessions = [];
  // Working by the fresh look only.
  state.working = true;
  await settle(ci);
  assert.equal(state.starts.length, 0);
  state.working = false;
  state.unfinished = 1;
  garden.fetchedAt = NOW + 1;
  assert.equal((await settle(ci)).stage, 'pending');
  assert.equal(state.starts.length, 0);
  state.unfinished = 0;
  garden.fetchedAt = NOW + 2;
  await settle(ci);
  assert.equal(state.starts.length, 1);
});

test('waits for an agent whose subagent still runs after its turn', async t => {
  const { directory, garden, state, fixer, settle } = await fixture(t);
  const ci = fixer();
  const rows = (status: 'busy' | 'idle') => waitingAgent({ repo: garden, path: join(directory, 'garden'), issue: 7, now: NOW }, status).rows;
  state.sessions = rows('busy');
  assert.equal((await settle(ci)).stage, 'held');
  assert.equal(state.starts.length, 0);
  state.sessions = rows('idle');
  await settle(ci);
  assert.equal(state.starts.length, 1);
});

test('starts nothing when off, for a fork, a skip label or a changed PR', async t => {
  const { garden, state, fixer, settle } = await fixture(t);
  const pr = garden.prs!.find(item => item.number === 10)!;
  for (const ci of [{ autoFix: false }, { attempts: 0 }]) {
    state.settings.ci = ci;
    assert.equal((await settle(fixer())).stage, 'off');
  }
  delete state.settings.ci;
  pr.labels = ['CI:Manual'];
  assert.equal((await settle(fixer())).stage, 'skipped');
  pr.labels = [];
  pr.fork = true;
  // A fork is tied to its issue only by closing it.
  pr.closes = [garden.issues!.find(issue => issue.number === 7)!.url];
  assert.equal((await settle(fixer())).stage, 'skipped');
  pr.fork = false;
  state.conclusion = 'cancelled';
  assert.equal((await settle(fixer())).stage, 'skipped');
  state.conclusion = 'failure';
  for (const changed of [{ open: false }, { head: 'newer' }, { fork: true }, { labels: ['ci:manual'] }]) {
    state.pull = { ...state.pull, open: true, head: 'sample-10', fork: false, labels: [], ...changed };
    await settle(fixer());
  }
  assert.equal(state.starts.length, 0);
});

test('a start that fails is not retried for that head', async t => {
  const { state, fixer, settle } = await fixture(t);
  state.reply = { status: 409, body: { message: '#7 did not start: Workspace not trusted. Run claude there once.' } };
  const ci = fixer();
  const fix = await settle(ci);
  await settle(ci);
  assert.equal(state.starts.length, 1);
  assert.deepEqual([fix.stage, fix.reason], ['failed', state.reply.body.message]);
});

test('a slow start counts as an attempt', async t => {
  const { state, fixer, settle } = await fixture(t);
  state.reply = { status: 502, body: { message: '#7 took too long and may still start.', maybe: true } };
  assert.equal((await settle(fixer())).attempts, 1);
});

test('picks the last host, else an enabled CLI', async t => {
  const first = await fixture(t);
  first.state.settings.agents = { codex: { enabled: true } };
  await settle(first);
  assert.equal(first.state.starts[0].host, 'codex');
  const none = await fixture(t);
  none.state.settings.agents = {};
  const fix = await settle(none);
  assert.deepEqual([fix.stage, fix.reason, none.state.starts.length], ['failed', 'Enable Claude or Codex under Update first', 0]);
  function settle(made: Awaited<ReturnType<typeof fixture>>) { return made.settle(made.fixer()); }
});

test('an owner failure stays the owner\'s while its runs are read again', async t => {
  const { garden, state, fixer, settle } = await fixture(t);
  state.conclusion = 'cancelled';
  const ci = fixer();
  assert.equal((await settle(ci)).stage, 'skipped');
  garden.fetchedAt = NOW + 1;
  await ci.scan([garden], state.sessions);
  assert.equal(ci.state('garden')![0].stage, 'skipped');
  state.settings.agents = {};
  garden.fetchedAt = NOW + 2;
  await ci.scan([garden], state.sessions);
  assert.equal(ci.state('garden')![0].stage, 'failed');
});
