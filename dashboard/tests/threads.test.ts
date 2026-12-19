import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Threads } from '../server/threads.ts';
import type { AppServer } from '../server/codex.ts';

const agent = { cwd: '/orchard', model: 'configured', effort: 'high', prompt: 'Work #7', name: 'orchard-7' };

/** An app-server that records requests and lets a test send its notifications. */
function fake({ stuck = false, fail = '', late = false, release = 'immediate', loaded = [] as string[] } = {}) {
  const sent: [string, any][] = [];
  const listeners = new Map<string, (params: unknown) => void>();
  let exit = () => {};
  let threads = 0;
  const held: string[] = [];
  const server = {
    hold: (...methods: string[]) => held.push(...methods),
    on: (method: string, listener: (params: unknown) => void) => listeners.set(method, listener),
    onExit: (listener: () => void) => { exit = listener; },
    async request(method: string, params: any) {
      sent.push([method, params]);
      if (method === fail) throw new Error(`${method} failed`);
      if (method === 'thread/loaded/list') return { data: loaded };
      if (method === 'thread/resume') return { thread: { id: params.threadId, cwd: agent.cwd, path: '/sessions/one.jsonl',
        status: { type: 'active', activeFlags: ['waitingOnApproval'] }, turns: [{ id: 'continuing', status: 'inProgress' }] } };
      if (method === 'thread/start') return { thread: { id: `thread-${++threads}`, path: '/rollouts/one.jsonl' } };
      if (method === 'turn/start') return { turn: { id: `turn-${params.threadId}` } };
      if (method === 'turn/interrupt' && late) {
        emit('turn/completed', { threadId: params.threadId, turn: { id: params.turnId, status: 'completed' } });
        throw new Error('no active turn');
      }
      if (method === 'turn/interrupt' && !stuck) {
        setImmediate(() => emit('turn/completed', { threadId: params.threadId, turn: { id: params.turnId } }));
      }
      if (method === 'thread/unsubscribe') {
        if (release === 'immediate') emit('thread/closed', params);
        return { status: release === 'gone' ? 'notLoaded' : 'unsubscribed' };
      }
      return {};
    },
  };
  const emit = (method: string, params: unknown) => listeners.get(method)!(params);
  return { server: server as unknown as AppServer, sent, held, emit, exit: () => exit() };
}

async function setup(options?: Parameters<typeof fake>[0]) {
  const directory = await mkdtemp(join(tmpdir(), 'threads-'));
  const codex = fake(options);
  const connecting = { wait: Promise.resolve() };
  const threads = new Threads(async () => { await connecting.wait; return codex.server; }, directory, () => 5000, 20);
  const lines = async (id: string) => (await readFile(join(directory, 'events', 'sessions', `codex-${id}.jsonl`), 'utf8'))
    .trim().split('\n').map(text => JSON.parse(text));
  const line = async (id: string) => (await lines(id)).at(-1);
  // Closing waits for the records still being written to the folder.
  const clean = async () => { await threads.close(); await rm(directory, { recursive: true, force: true }); };
  return { ...codex, threads, connecting, lines, line, clean };
}

test('starts a named thread with the launcher\'s settings and follows its state', async () => {
  const { threads, sent, held, emit, clean } = await setup();
  assert.equal(await threads.start(agent), 'thread-1');
  assert.deepEqual(sent, [
    ['thread/start', { cwd: '/orchard', model: 'configured' }],
    ['thread/name/set', { threadId: 'thread-1', name: 'orchard-7' }],
    ['turn/start', { threadId: 'thread-1', model: 'configured', effort: 'high',
      input: [{ type: 'text', text: 'Work #7', text_elements: [] }] }],
  ]);
  assert.ok(held.includes('item/commandExecution/requestApproval'));
  const state = () => threads.list()[0].state;
  assert.equal(state(), 'working');
  emit('thread/status/changed', { threadId: 'thread-1', status: { type: 'active', activeFlags: ['waitingOnApproval'] } });
  assert.equal(state(), 'waiting');
  assert.equal(threads.running().length, 1);
  emit('thread/status/changed', { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } });
  assert.equal(state(), 'working');
  emit('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-thread-1' } });
  assert.equal(state(), 'finished');
  assert.equal(threads.running().length, 0);
  await threads.start(agent);
  assert.equal(threads.list().length, 2);
  await clean();
});

test('a stop interrupts, waits for the turn and then lets go', async () => {
  const { threads, sent, line, lines, clean } = await setup();
  await threads.start(agent);
  await threads.stop('thread-1');
  assert.deepEqual((await lines('thread-1')).map(item => [item.event, item.name]), [['started', 'orchard-7'], ['working', 'orchard-7'], ['ended', 'orchard-7']]);
  assert.deepEqual(sent.slice(3), [
    ['turn/interrupt', { threadId: 'thread-1', turnId: 'turn-thread-1' }],
    ['thread/unsubscribe', { threadId: 'thread-1' }],
  ]);
  assert.deepEqual(threads.list(), []);
  assert.deepEqual(await line('thread-1'), { v: 1, event: 'ended', session: 'thread-1', cwd: '/orchard',
    transcript: '/rollouts/one.jsonl', time: 5000, name: 'orchard-7', turnAt: 5000 });
  await clean();
});

test('a turn that does not end keeps its thread', async () => {
  const { threads, sent, clean } = await setup({ stuck: true });
  await threads.start(agent);
  await assert.rejects(threads.stop('thread-1'), /did not stop/);
  assert.equal(threads.running().length, 1);
  assert.ok(!sent.some(([method]) => method === 'thread/unsubscribe'));
  await assert.rejects(threads.dismiss(threads.list()[0]), /Stop it instead/);
  await clean();
});

test('opening a terminal leaves the pending approval and turn intact, even on dashboard exit', async t => {
  const { threads, emit, sent, line, clean } = await setup();
  t.after(clean);
  const id = await threads.start(agent);
  emit('thread/status/changed', { threadId: id, status: { type: 'active', activeFlags: ['waitingOnApproval'] } });
  await threads.handOver(threads.list()[0]);
  assert.equal((await line(id)).terminal, true);
  assert.equal(threads.list()[0].state, 'waiting');
  assert.equal(threads.busy(), true);
  assert.deepEqual(threads.running(), []);
  emit('thread/status/changed', { threadId: id, status: { type: 'active', activeFlags: [] } });
  assert.equal(threads.list()[0].state, 'working');
  await threads.close();
  assert.deepEqual(sent.map(([method]) => method), ['thread/start', 'thread/name/set', 'turn/start']);
});

test('Stop interrupts only the current turn and does not wait for other subscribers to exit', async t => {
  const { threads, emit, sent, clean } = await setup({ release: 'manual' });
  t.after(clean);
  const id = await threads.start(agent);
  const other = await threads.start(agent);
  await threads.handOver(threads.list()[0]);
  emit('turn/started', { threadId: id, turn: { id: 'next' } });
  emit('turn/completed', { threadId: id, turn: { id: 'turn-' + id } });
  await threads.stop(id);
  assert.deepEqual(sent.slice(-2), [
    ['turn/interrupt', { threadId: id, turnId: 'next' }],
    ['thread/unsubscribe', { threadId: id }],
  ]);
  assert.deepEqual(threads.running().map(row => row.id), [other]);
  emit('thread/closed', { threadId: other });
  assert.equal(threads.busy(), false);
});

test('a subscription failure is reported after the turn has stopped', async t => {
  const { threads, line, clean } = await setup({ fail: 'thread/unsubscribe' });
  t.after(clean);
  const id = await threads.start(agent);
  await assert.rejects(threads.stop(id), /unsubscribe failed/);
  assert.deepEqual(threads.list(), []);
  assert.equal((await line(id)).event, 'ended');
});

test('a failed start and an ended app-server leave no live thread', async () => {
  const failed = await setup({ fail: 'turn/start' });
  await assert.rejects(failed.threads.start(agent), /turn\/start failed/);
  assert.deepEqual(failed.threads.list(), []);
  await failed.clean();
  const { threads, exit, line, clean } = await setup();
  await threads.start(agent);
  exit();
  assert.deepEqual(threads.list(), []);
  await new Promise(done => setImmediate(done));
  await threads.close();
  assert.equal((await line('thread-1')).event, 'ended');
  await clean();
});

test('rejoins only still-loaded dashboard threads and keeps terminal turns alive on exit', async t => {
  const { threads, sent, clean } = await setup({ loaded: ['mine', 'theirs'] });
  t.after(clean);
  const left = { host: 'codex' as const, event: 'working' as const, at: 1, cwd: '/orchard' };
  await threads.recover([{ ...left, id: 'mine', name: agent.name, terminal: true }, { ...left, id: 'theirs' }]);
  assert.deepEqual(threads.list().map(row => [row.id, row.state, row.turn]), [['mine', 'waiting', 'continuing']]);
  assert.equal(threads.busy(), true);
  await threads.close();
  assert.deepEqual(sent, [['thread/loaded/list', {}], ['thread/resume', { threadId: 'mine' }]]);
});

test('a failed start preserves its original error without waiting for thread unload', async t => {
  const { threads, line, clean } = await setup({ fail: 'turn/start', release: 'manual' });
  t.after(clean);
  await assert.rejects(threads.start(agent), /turn\/start failed/);
  assert.equal((await line('thread-1')).event, 'ended');
});

test('closing stops every agent', async () => {
  const { threads, sent, clean } = await setup();
  await Promise.all([threads.start(agent), threads.start({ ...agent, name: 'orchard-8' })]);
  await threads.close();
  assert.equal(sent.filter(([method]) => method === 'turn/interrupt').length, 2);
  assert.deepEqual(threads.list(), []);
  await clean();
});

test('nothing starts once the dashboard stops, also not a start in progress', async () => {
  const { threads, connecting, sent, clean } = await setup();
  const connected = Promise.withResolvers<void>();
  connecting.wait = connected.promise;
  const starting = assert.rejects(threads.start(agent), /stopping/);
  assert.equal(threads.busy(), true);
  const closing = threads.close();
  connected.resolve();
  await Promise.all([starting, closing]);
  assert.equal(threads.busy(), false);
  await assert.rejects(threads.start(agent), /stopping/);
  assert.deepEqual(sent, []);
  await clean();
});

test('a stop that meets the end of the turn still lets go', async () => {
  const { threads, sent, clean } = await setup({ late: true });
  await threads.start(agent);
  await threads.stop('thread-1');
  assert.deepEqual(threads.list(), []);
  assert.equal(sent.at(-1)![0], 'thread/unsubscribe');
  await clean();
});

test('a failed turn says so', async () => {
  const { threads, emit, clean } = await setup();
  await threads.start(agent);
  emit('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-thread-1', status: 'failed' } });
  assert.deepEqual([threads.list()[0].state, threads.list()[0].last], ['finished', 'failed']);
  await threads.close();
  await clean();
});

test('ends what an earlier dashboard left, but not what a terminal has', async () => {
  const { threads, line, clean } = await setup();
  const left = { host: 'codex' as const, event: 'working' as const, at: 1, cwd: '/orchard' };
  await threads.recover([{ ...left, id: 'lost', name: 'orchard-7' }, { ...left, id: 'other' },
    { ...left, id: 'moved', name: 'orchard-8', terminal: true }]);
  assert.deepEqual([(await line('lost')).event, (await line('lost')).name], ['ended', 'orchard-7']);
  await assert.rejects(line('other'));
  await assert.rejects(line('moved'));
  await threads.handOver({ id: 'lost', cwd: '/orchard', name: 'orchard-7' });
  assert.equal((await line('lost')).terminal, true);
  await clean();
});
