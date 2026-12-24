import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Adapter, Context, Found } from '../server/agents.ts';
import { agyLimits, claudeLimits, codexLimits, windowLabel } from '../server/limits.ts';
import { tokenReader, UsageReader } from '../server/usage.ts';
import { startLimits, usageForStart } from '../startLimits.ts';
import type { LimitWindow, ToolId } from '../types.ts';

const NOW = Date.parse('2026-12-19T12:00:00Z');
const found: Found = { path: '/bin/x', version: '1.0.0', install: 'native' };
const context = {} as Context;

async function temporary(t: { after: (callback: () => Promise<void>) => void }) {
  const directory = await mkdtemp(join(tmpdir(), 'usage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('claude limits from the file', async t => {
  const file = join(await temporary(t), 'limits.json');
  assert.deepEqual(await claudeLimits(file), []);
  const reading = { v: 1, at: 100, five_hour: { used_percentage: 32.4, resets_at: 200 },
    seven_day: { used_percentage: 110, resets_at: null } };
  await writeFile(file, JSON.stringify(reading), 'utf8');
  assert.deepEqual(await claudeLimits(file), [
    { id: 'five_hour', label: '5-hour', minutes: 300, remaining: 67.6, resetsAt: 200_000, readAt: 100_000 },
    { id: 'seven_day', label: 'Weekly', minutes: 10080, remaining: 0, readAt: 100_000 },
  ]);
  await writeFile(file, '{}', 'utf8');
  await assert.rejects(claudeLimits(file), /Unexpected limits.json/);
});

test('codex limits by bucket', () => {
  const window = (usedPercent: number, windowDurationMins: number) => ({ usedPercent, windowDurationMins, resetsAt: 50 });
  const snapshot = { limitId: 'codex', primary: window(36, 300), secondary: window(88, 10080) };
  assert.deepEqual(codexLimits({ rateLimits: snapshot }, NOW).map(item => [item.label, item.remaining, item.resetsAt]),
    [['5-hour', 64, 50_000], ['Weekly', 12, 50_000]]);
  const two = { codex: snapshot, extra: { limitName: 'Spark', primary: window(0, 1440), secondary: null } };
  assert.deepEqual(codexLimits({ rateLimitsByLimitId: two }, NOW).map(item => item.label),
    ['codex 5-hour', 'codex Weekly', 'Spark 1-day']);
  assert.deepEqual(codexLimits(null, NOW), []);
});

test('antigravity limits from the real output', async () => {
  const output = await readFile(new URL('fixtures/agy-usage.json', import.meta.url), 'utf8');
  const windows = agyLimits(output, NOW);
  assert.equal(windows.length, 1);
  assert.deepEqual({ ...windows[0], resetsAt: undefined },
    { id: 'gemini-weekly', label: 'Weekly', minutes: 10080, remaining: 100, resetsAt: undefined, readAt: NOW });
  assert.ok(windows[0].resetsAt! > 0);
  assert.throws(() => agyLimits('{"status":"ERROR"}', NOW), /Unexpected/);
  const groups = [{ buckets: [{ window: 'weekly', remaining_fraction: 1 }] },
    { name: 'Other', buckets: [{ window: '5h', remaining_fraction: 0.5 }] }];
  assert.deepEqual(agyLimits(JSON.stringify({ command: { data: { groups } } }), NOW).map(item => item.label),
    ['Weekly', 'Other 5-hour']);
});

test('checks used percentages for each window and waits for the last reset', () => {
  const window = (minutes: number, remaining: number, resetsAt = NOW + 1) =>
    ({ id: String(minutes), label: windowLabel(minutes), minutes, remaining, resetsAt, readAt: NOW });
  const check = (windows: LimitWindow[], settings = {}) =>
    usageForStart({ id: 'codex', name: 'Codex', state: 'ok', windows }, startLimits(settings), NOW);
  for (const [minutes, left, key] of [[300, 20, 'fiveHourStartBelow'], [10080, 10, 'weeklyStartBelow']] as const) {
    for (const remaining of [left, left + 0.1]) assert.equal(check([window(minutes, remaining)]).hold, undefined);
    assert.equal(check([window(minutes, left - 0.1)]).hold?.used, 100 - left + 0.1);
    assert.equal(check([window(minutes, 0)], { [key]: 100 }).hold, undefined);
    assert.equal(check([window(minutes, 99)], { [key]: 0 }).hold?.used, 1);
  }
  const short = window(300, 1), week = window(10080, 2, NOW + 10);
  assert.equal(check([short, week, short]).hold?.label, 'Weekly');
  assert.equal(check([short, week], { weeklyStartBelow: 100 }).hold?.label, '5-hour');
  assert.equal(check([short, { ...week, resetsAt: undefined }]).hold?.label, 'Weekly');
  assert.equal(check([window(300, 1, NOW), { ...week, resetSinceReading: true }, window(120, 0)]).hold, undefined);
  assert.equal(check([]).hold, undefined);
  assert.equal(usageForStart(undefined, startLimits(), NOW).hold, undefined);
});

test('labels any window length', () => {
  assert.deepEqual([300, 10080, 60, 90, 4320].map(windowLabel), ['5-hour', 'Weekly', '1-hour', '1.5-hour', '3-day']);
});

function reader() {
  const state = { now: NOW, busy: false, fail: '', empty: false, calls: [] as string[] };
  const window: LimitWindow = { id: 'w', label: 'Weekly', remaining: 40, resetsAt: NOW + 60_000, readAt: NOW };
  const adapter = (id: ToolId) => ({ id, name: id, limits: async () => {
    state.calls.push(id);
    if (state.fail) throw new Error(state.fail);
    return state.empty ? [] : [window];
  } }) as unknown as Adapter;
  const tools: Partial<Record<ToolId, { found?: Found; on: boolean }>> = {
    claude: { found, on: true }, codex: { found, on: true }, antigravity: { on: false },
  };
  const usage = new UsageReader({
    adapters: (['claude', 'codex', 'antigravity'] as ToolId[]).map(adapter), context,
    updates: { get busy() { return state.busy; }, tool: id => tools[id] }, now: () => state.now,
  });
  const read = async () => { await usage.refresh(); await usage.idle(); return usage.current(); };
  return { state, tools, usage, read };
}

test('an update delays the first limit check but an empty or failed answer ends the wait', async () => {
  for (const answer of ['ok', 'none', 'error']) {
    const { usage, state, read } = reader();
    state.busy = true;
    await read();
    assert.equal(usage.reading('claude'), true);
    assert.equal(usage.reading('codex'), true);
    assert.deepEqual((await usage.state()).reading, ['claude', 'codex']);
    state.busy = false;
    state.empty = answer === 'none';
    state.fail = answer === 'error' ? 'offline' : '';
    const [claude, codex] = await read();
    assert.equal(claude.state, answer);
    assert.equal(codex.state, answer);
    assert.equal(usage.reading('claude'), false);
    assert.equal(usage.reading('codex'), false);
  }
});

test('waits for updates', async () => {
  const { state, read } = reader();
  state.busy = true;
  assert.deepEqual((await read()).map(tool => tool.state), ['missing']);
  assert.deepEqual(state.calls, []);
  state.busy = false;
  await read();
  await read();
  // Claude's file is read every time; a CLI only every five minutes.
  assert.deepEqual(state.calls, ['claude', 'codex', 'claude']);
});

test('keeps the last reading on error', async () => {
  const { state, tools, read } = reader();
  await read();
  state.fail = 'offline\nmore';
  state.now += 5 * 60_000;
  const [claude, codex] = await read();
  assert.equal(codex.state, 'error');
  assert.equal(codex.message, 'offline');
  assert.equal(codex.windows.length, 1);
  assert.equal(claude.windows.length, 1);
  tools.codex = { found, on: false };
  assert.equal((await read())[1].state, 'off');
});

test('reset since the last reading', async () => {
  const { state, read } = reader();
  assert.equal((await read())[0].windows[0].resetSinceReading, undefined);
  state.now += 60_000;
  const [claude] = await read();
  assert.equal(claude.windows[0].resetSinceReading, true);
  assert.equal(claude.windows[0].remaining, 100);
});

test('tokens per issue', async () => {
  const state = { now: NOW, fail: false, calls: [] as string[] };
  const usage = new UsageReader({
    adapters: [], context, updates: { busy: false, tool: () => undefined }, now: () => state.now,
    tokens: async (path, host, since) => {
      state.calls.push(`${path} ${host} ${since}`);
      if (path === 'empty') return '{"v":1,"issues":[]}';
      if (state.fail && host === 'codex') throw new Error('offline');
      const issues = host === 'claude' ? [{ issue: '104', input: 10, output: 2 }]
        : [{ issue: '9', input: 5, output: 1 }, { issue: '104', input: 3, output: 1 }, { issue: '7', input: 0, output: 0 }];
      return JSON.stringify({ v: 1, host, issues });
    },
  });
  const repos = [{ folder: 'atlas', path: 'atlas' }, { folder: 'empty', path: 'empty' }];
  await usage.count(repos);
  const issues = [
    { issue: '9', codex: { input: 5, output: 1 } },
    { issue: '104', claude: { input: 10, output: 2 }, codex: { input: 3, output: 1 } },
  ];
  assert.deepEqual((await usage.state(repos)).tokens, [{ folder: 'atlas', issues }]);
  assert.equal(state.calls.length, 4);
  assert.equal(state.calls[0], 'atlas claude 2026-12-12T12:00:00.000Z');
  state.fail = true;
  state.now += 15 * 60_000;
  await usage.count(repos);
  assert.deepEqual((await usage.state()).tokens, [{ folder: 'atlas', error: 'offline', issues }]);
});

test('runs this checkout\'s usage.py in the repository', async () => {
  const calls: string[][] = [];
  const system = { platform: 'darwin', env: { PATH: '/bin' }, exists: (path: string) => path === '/bin/uv',
    realpath: (path: string) => path };
  const read = tokenReader('checkout', system, cwd => async command => {
    calls.push([cwd, ...command]);
    return { stdout: '{}', stderr: '', exitCode: 0 };
  });
  assert.equal(await read('repo', 'codex', 'then'), '{}');
  assert.deepEqual(calls, [['repo', '/bin/uv', 'run', '--no-project', '--python', '>=3.14',
    join('checkout', 'plugins', 'py-flow', 'scripts', 'usage.py'), '--json', '--host', 'codex', '--since', 'then']]);
});
