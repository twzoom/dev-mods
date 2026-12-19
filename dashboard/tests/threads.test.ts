import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Threads } from '../server/threads.ts';
import type { AppServer } from '../server/codex.ts';

const agent = { cwd: '/orchard', model: 'configured', effort: 'high', prompt: 'Work #7', name: 'orchard-7' };

/** An app-server that records requests and lets a test send its notifications. */
function fake({ stuck = false, fail = '' } = {}) {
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
      if (method === 'thread/start') return { thread: { id: `thread-${++threads}`, path: '/rollouts/one.jsonl' } };
      if (method === 'turn/start') return { turn: { id: `turn-${params.threadId}` } };
      if (method === 'turn/interrupt' && !stuck) {
        setImmediate(() => emit('turn/completed', { threadId: params.threadId, turn: { id: params.turnId } }));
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
  const threads = new Threads(async () => codex.server, directory, () => 5000, 20);
  const line = async (id: string) => JSON.parse(await readFile(join(directory, 'events', 'sessions', `codex-${id}.jsonl`), 'utf8'));
  return { ...codex, threads, line, clean: () => rm(directory, { recursive: true, force: true }) };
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
  const { threads, sent, line, clean } = await setup();
  await threads.start(agent);
  await threads.stop('thread-1');
  assert.deepEqual(sent.slice(3), [
    ['turn/interrupt', { threadId: 'thread-1', turnId: 'turn-thread-1' }],
    ['thread/unsubscribe', { threadId: 'thread-1' }],
  ]);
  assert.deepEqual(threads.list(), []);
  assert.deepEqual(await line('thread-1'), { v: 1, event: 'ended', session: 'thread-1', cwd: '/orchard',
    transcript: '/rollouts/one.jsonl', time: 5000, name: 'orchard-7' });
  await clean();
});

test('a turn that does not end keeps its thread', async () => {
  const { threads, sent, clean } = await setup({ stuck: true });
  await threads.start(agent);
  await assert.rejects(threads.stop('thread-1'), /did not stop/);
  assert.equal(threads.running().length, 1);
  assert.ok(!sent.some(([method]) => method === 'thread/unsubscribe'));
  await clean();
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
  await threads.close();
  assert.equal((await line('thread-1')).event, 'ended');
  await clean();
});

test('closing stops every agent', async () => {
  const { threads, sent, clean } = await setup();
  await Promise.all([threads.start(agent), threads.start({ ...agent, name: 'orchard-8' })]);
  await threads.close();
  assert.equal(sent.filter(([method]) => method === 'turn/interrupt').length, 2);
  assert.deepEqual(threads.list(), []);
  await clean();
});
