import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { Threads } from '../server/threads.ts';
import { CodexError, type AppServer } from '../server/codex.ts';
import { merge } from '../server/sessions.ts';
import { inboxItems } from '../server/inbox.ts';
import { hasWork } from '../waits.ts';

const agent = { cwd: '/orchard', model: 'configured', effort: 'high', prompt: 'Work #7', name: 'orchard-7' };

/** An app-server that records requests and lets a test send its notifications. */
function fake({ stuck = false, fail = '', late = false, release = 'immediate', loaded = [] as string[], items = undefined as object[] | undefined,
  children = {} as Record<string, string>, unread = { times: 0, answered: false } } = {}) {
  const sent: [string, any][] = [];
  const listeners = new Map<string, (params: unknown) => void>();
  let exit = () => {};
  let ask = (_id: number, _method: string, _params: unknown) => {};
  const responses: [unknown, unknown][] = [];
  let threads = 0;
  const held: string[] = [];
  const server = {
    hold: (...methods: string[]) => held.push(...methods),
    on: (method: string, listener: (params: unknown) => void) => listeners.set(method, listener),
    onExit: (listener: () => void) => { exit = listener; },
    onRequest: (listener: typeof ask) => { ask = listener; },
    respond: (id: unknown, result: unknown) => responses.push([id, result]),
    async request(method: string, params: any) {
      sent.push([method, params]);
      if (method === fail) throw new Error(`${method} failed`);
      if (method === 'thread/loaded/list') return { data: loaded };
      if (method === 'thread/resume') return { thread: { id: params.threadId, cwd: agent.cwd, path: '/sessions/one.jsonl',
        status: { type: 'active', activeFlags: ['waitingOnApproval'] }, turns: [{ id: 'continuing', status: 'inProgress', items }] } };
      if (method === 'thread/read' && unread.times-- > 0) throw new (unread.answered ? CodexError : Error)('not read');
      if (method === 'thread/read') return { thread: { status: { type: children[params.threadId] ?? 'notLoaded' } } };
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
  return { server: server as unknown as AppServer, sent, held, emit, responses,
    ask: (id: number, method: string, params: unknown) => ask(id, method, params), exit: () => exit() };
}

async function setup(options?: Parameters<typeof fake>[0]) {
  const directory = await mkdtemp(join(tmpdir(), 'threads-'));
  const codex = fake(options);
  const connecting = { wait: Promise.resolve(), refused: 0, asked: 0 };
  const threads = new Threads(async () => {
    connecting.asked++;
    await connecting.wait;
    if (connecting.refused-- > 0) throw new Error('Codex is being updated');
    return codex.server;
  }, directory, () => 5000, 20);
  const lines = async (id: string) => (await readFile(join(directory, 'events', 'sessions', `codex-${id}.jsonl`), 'utf8'))
    .trim().split('\n').map(text => JSON.parse(text));
  const line = async (id: string) => (await lines(id)).at(-1);
  // Closing waits for the records still being written to the folder.
  const clean = async () => { await threads.close(); await rm(directory, { recursive: true, force: true }); };
  return { ...codex, directory, threads, connecting, lines, line, clean };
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

test('agents come back after an update of Codex that refused the first reconnections', async t => {
  const loaded = ['one', 'two', 'three'];
  const { threads, connecting, exit, line, clean } = await setup({ loaded });
  t.after(clean);
  const left = (id: string) => ({ host: 'codex' as const, id, event: 'finished' as const, at: 1, cwd: '/orchard', name: `orchard-${id}` });
  await threads.recover(loaded.map(left));
  assert.equal(threads.list().length, 3);
  // The update restarts the daemon, which forgets one of them.
  loaded.splice(2, 1);
  Object.assign(connecting, { refused: 2, asked: 0 });
  exit();
  assert.deepEqual(threads.list(), []);
  // The owner says meanwhile that this one is over.
  await threads.dismiss(left('two'));
  while (!threads.list().length) await setTimeout(5);
  await setTimeout(50);
  assert.deepEqual(threads.list().map(row => row.id), ['one']);
  assert.equal((await line('three')).event, 'ended');
  // It asks no more once every session is accounted for.
  assert.equal(connecting.asked, 3);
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

test('the page answers what Codex asks, once and as it was shown', async t => {
  const { threads, ask, emit, responses, sent, clean } = await setup();
  t.after(clean);
  const threadId = await threads.start(agent);
  const base = { threadId, turnId: 'turn-thread-1', itemId: 'item' };
  const asks = () => threads.list()[0].asks ?? [];
  ask(1, 'item/tool/requestUserInput', { ...base, questions: [
    { id: 'q', header: 'Color', question: 'Which?', isOther: false, isSecret: false, options: [{ label: 'Red', description: 'Warm' }] },
    { id: 'name', header: '', question: 'Name?', isOther: false, isSecret: false, options: null }] });
  const [question] = asks();
  assert.deepEqual(question, { id: '1-0', at: 5000, kind: 'question', questions: [
    { id: 'q', header: 'Color', question: 'Which?', multi: false, other: false, options: [{ label: 'Red', description: 'Warm' }] },
    { id: 'name', header: '', question: 'Name?', multi: false, other: true, options: [] }] });
  for (const answers of [{ q: ['Red'] }, { q: ['Blue'], name: ['x'] }, { q: ['Red', 'Red'], name: ['x'] }] as Record<string, string[]>[]) {
    await assert.rejects(threads.answer(threadId, '1-0', { answers }), /Answer every question/);
  }
  await assert.rejects(threads.answer(threadId, '1-0', { allow: true }), /Answer every question/);
  await threads.answer(threadId, '1-0', { answers: { q: ['Red'], name: ['Rosa'] } });
  assert.deepEqual(responses, [[1, { answers: { q: { answers: ['Red'] }, name: { answers: ['Rosa'] } } }]]);
  await assert.rejects(threads.answer(threadId, '1-0', { answers: { q: ['Red'], name: ['Rosa'] } }), /already answered/);

  ask(2, 'item/commandExecution/requestApproval', { ...base, kind: 'command', command: 'rm -r build\u202e', cwd: '/orchard', reason: 'Clean' });
  assert.deepEqual(asks(), [{ id: '2-0', at: 5000, kind: 'permission', tool: 'Command', reason: 'Clean',
    text: 'rm -r build\\u{202e}\ncwd: /orchard' }]);
  await threads.answer(threadId, '2-0', { allow: false, reason: 'Keep it' });
  assert.deepEqual(responses.at(-1), [2, { decision: 'decline' }]);
  assert.deepEqual(sent.at(-1), ['turn/steer', { threadId, expectedTurnId: 'turn-thread-1', clientUserMessageId: 'dashboard-denial-2-0',
    input: [{ type: 'text', text: 'Keep it', text_elements: [] }] }]);

  const changes = (diff: string) => [{ path: '/orchard/a.txt', kind: { type: 'update', move_path: null }, diff }];
  emit('item/started', { threadId, item: { type: 'fileChange', id: 'item', changes: changes('+one') } });
  ask(3, 'item/fileChange/requestApproval', base);
  assert.equal((asks()[0] as { text: string }).text, 'update /orchard/a.txt\n+one');
  emit('item/fileChange/patchUpdated', { itemId: 'item', changes: changes('+two') });
  await assert.rejects(threads.answer(threadId, '3-0', { allow: true }), /already answered/);
  await threads.answer(threadId, '3-1', { allow: true });
  assert.deepEqual(responses.at(-1), [3, { decision: 'accept' }]);

  ask(4, 'item/commandExecution/requestApproval', { ...base, command: 'ls' });
  emit('serverRequest/resolved', { threadId, requestId: 4 });
  assert.deepEqual(asks(), []);
});

const asyncMessage = { type: 'agentMessage', id: 'msg', delivery: 'async', questions: [
  { title: 'Which color?', options: ['Red', 'Blue'] }, { title: 'What name?', options: null }] };

test('an async message puts a working turn in Needs you and steers it once with words and files', async t => {
  const { threads, emit, sent, responses, lines, clean } = await setup();
  t.after(clean);
  const threadId = await threads.start(agent);
  const params = { threadId, turnId: 'turn-thread-1', item: asyncMessage };
  const sessions = () => merge([], undefined, [], 5000, threads.list());
  const inbox = () => inboxItems({ repos: [], sessions: sessions() });
  emit('item/started', params);
  for (const item of [{ ...asyncMessage, delivery: null }, { ...asyncMessage, questions: null }, { ...asyncMessage, questions: [] }]) {
    emit('item/completed', { ...params, item });
  }
  assert.equal(threads.list()[0].asks, undefined);
  emit('item/completed', params);
  emit('thread/status/changed', { threadId, status: { type: 'active', activeFlags: [] } });
  const [session] = sessions();
  assert.deepEqual([session.state, session.group, session.notification], ['waiting', 'needs-input', 'elicitation_dialog']);
  assert.ok(hasWork(session), 'nothing may cut off the turn');
  assert.deepEqual(session.asks, [{ id: 'async-msg', at: 5000, kind: 'question', questions: [
    { id: '1', question: 'Which color?', multi: false, other: true, options: [{ label: 'Red' }, { label: 'Blue' }] },
    { id: '2', question: 'What name?', multi: false, other: true, options: [] }] }]);
  assert.deepEqual(inbox().map(item => item.kind), ['agent-waiting']);
  assert.doesNotMatch(JSON.stringify(inbox()), /color|Red/);
  await assert.rejects(threads.answer(threadId, 'async-msg', { answers: { 1: ['Red'] } }), /Answer every question/);
  const send = () => threads.answer(threadId, 'async-msg', { answers: { 1: ['Blue'], 2: ['Rosa'] }, shares: { 2: 'share' } },
    new Map([['2', 'Files: one']]));
  await Promise.all([send(), assert.rejects(send(), /already answered/)]);
  assert.deepEqual(sent.filter(([method]) => method === 'turn/steer'), [['turn/steer', { threadId, expectedTurnId: params.turnId,
    clientUserMessageId: 'async-msg', input: [{ type: 'text', text: 'Which color?\nBlue\n\nWhat name?\nRosa\nFiles: one', text_elements: [] }] }]]);
  assert.deepEqual(responses, []);
  assert.equal(sessions()[0].state, 'working');
  assert.deepEqual(inbox(), []);
  await threads.stop(threadId);
  assert.doesNotMatch(JSON.stringify(await lines(threadId)), /color|Red|Rosa|Files/);
});

test('a terminal can answer while the page connects, leaving a blocking question alone', async t => {
  const { threads, emit, ask, sent, connecting, clean } = await setup();
  t.after(clean);
  const threadId = await threads.start(agent);
  const base = { threadId, turnId: 'turn-thread-1' };
  emit('item/completed', { ...base, item: asyncMessage });
  ask(3, 'item/tool/requestUserInput', { ...base, questions: [{ id: 'q', question: 'Which?', options: null }] });
  const ready = Promise.withResolvers<void>();
  connecting.wait = ready.promise;
  const sending = threads.answer(threadId, 'async-msg', { answers: { 1: ['Blue'], 2: ['Rosa'] } });
  emit('item/completed', { ...base, item: { type: 'userMessage', id: 'reply' } });
  ready.resolve();
  await assert.rejects(sending, /already answered/);
  assert.deepEqual(threads.list()[0].asks?.map(item => item.id), ['1-0']);
  assert.ok(!hasWork(merge([], undefined, [], 5000, threads.list())[0]), 'a blocking question pauses the turn');
  assert.ok(!sent.some(([method]) => method === 'turn/steer'));
});

test('explaining a denial leaves the async question open for a files-only answer', async t => {
  const { threads, emit, ask, sent, clean } = await setup();
  t.after(clean);
  const threadId = await threads.start(agent);
  const base = { threadId, turnId: 'turn-thread-1' };
  ask(4, 'item/commandExecution/requestApproval', { ...base, command: 'test' });
  await threads.answer(threadId, '1-0', { allow: false, reason: 'Later' });
  // It can come before Codex records the reason.
  emit('item/completed', { ...base, item: { ...asyncMessage, questions: [{ title: 'Example?' }] } });
  emit('item/completed', { ...base, item: { type: 'userMessage', clientId: sent.at(-1)![1].clientUserMessageId } });
  await threads.answer(threadId, 'async-msg', { answers: { 1: [] }, shares: { 1: 'share' } }, new Map([['1', 'Files: one']]));
  assert.equal(sent.at(-1)![1].input[0].text, 'Example?\nFiles: one');
});

const colors = { answers: { 1: ['Blue'], 2: ['Rosa'] } };

test('an answer names its question when another one is open', async t => {
  const { threads, emit, sent, clean } = await setup();
  t.after(clean);
  const threadId = await threads.start(agent);
  for (const [id, title] of [['drop', 'Delete the old table?'], ['rename', 'Rename the column?']]) {
    emit('item/completed', { threadId, turnId: 'turn-thread-1', completedAtMs: 7000, item: { ...asyncMessage, id, questions: [{ title }] } });
  }
  await threads.answer(threadId, 'async-rename', { answers: { 1: ['Yes'] } });
  assert.equal(sent.at(-1)![1].input[0].text, 'Rename the column?\nYes');
  assert.deepEqual(threads.list()[0].asks?.map(({ id, at }) => [id, at]), [['async-drop', 7000]]);
});

test('an answer that Codex refuses can be given again, unless a terminal answered meanwhile', async t => {
  const { threads, emit, server, clean } = await setup();
  t.after(clean);
  const threadId = await threads.start(agent);
  const base = { threadId, turnId: 'turn-thread-1' };
  emit('item/completed', { ...base, item: asyncMessage });
  const request = server.request;
  let meanwhile = () => {};
  server.request = async (method, params) => {
    if (method !== 'turn/steer') return request(method, params);
    assert.equal(threads.list()[0].asks, undefined);
    meanwhile();
    throw new CodexError('not steerable');
  };
  await assert.rejects(threads.answer(threadId, 'async-msg', colors), /did not take the answer/);
  assert.equal(threads.list()[0].asks?.length, 1);
  meanwhile = () => emit('item/completed', { ...base, item: { type: 'userMessage', id: 'reply' } });
  await assert.rejects(threads.answer(threadId, 'async-msg', colors), /already answered/);
  assert.equal(threads.list()[0].asks, undefined);
});

test('an answer without a reply from Codex stays closed, also after a reconnection', async t => {
  const { threads, emit, exit, clean } = await setup({ loaded: ['one'], items: [asyncMessage, { ...asyncMessage, id: 'two' }], fail: 'turn/steer' });
  t.after(clean);
  await threads.recover([{ host: 'codex', id: 'one', name: agent.name, event: 'working', at: 4000 }]);
  await assert.rejects(threads.answer('one', 'async-msg', colors), /Could not confirm/);
  const asks = () => threads.list()[0]?.asks?.map(item => item.id);
  assert.deepEqual(asks(), ['async-two']);
  exit();
  assert.deepEqual(threads.list(), []);
  while (!threads.list().length) await setTimeout(5);
  assert.deepEqual(asks(), ['async-two']);
  await assert.rejects(threads.answer('one', 'async-msg', colors), /already answered/);
  emit('turn/completed', { threadId: 'one', turn: { id: 'continuing', status: 'completed' } });
  assert.equal(asks(), undefined);
});

test('an async question ends with its turn, even if a late message arrives', async t => {
  const { threads, emit, clean } = await setup();
  t.after(clean);
  const threadId = await threads.start(agent);
  const params = { threadId, turnId: 'turn-thread-1', item: asyncMessage };
  emit('item/completed', params);
  assert.equal(threads.list()[0].asks?.length, 1);
  emit('turn/completed', { threadId, turn: { id: params.turnId, status: 'completed' } });
  assert.equal(threads.list()[0].asks, undefined);
  emit('turn/started', { threadId, turn: { id: 'next' } });
  emit('item/completed', params);
  assert.equal(threads.list()[0].asks, undefined);
  await assert.rejects(threads.answer(threadId, 'async-msg', { answers: { 1: ['Red'], 2: ['Rose'] } }), /already answered/);
});

test('rejoining replays only unanswered async questions and a tagged reply resolves just its own', async t => {
  const items = [asyncMessage, { type: 'userMessage', id: 'answer' }, { ...asyncMessage, id: 'two' }, { ...asyncMessage, id: 'three' }];
  const { threads, emit, clean } = await setup({ loaded: ['one'], items });
  t.after(clean);
  await threads.recover([{ host: 'codex', id: 'one', name: agent.name, event: 'working', at: 4000 }]);
  const asks = () => threads.list()[0].asks?.map(item => item.id);
  assert.deepEqual(asks(), ['async-two', 'async-three']);
  emit('item/completed', { threadId: 'one', turnId: 'continuing', item: { type: 'userMessage', clientId: 'async-two' } });
  assert.deepEqual(asks(), ['async-three']);
});

test('files go with an answer to Codex', async t => {
  const { threads, ask, responses, clean } = await setup();
  t.after(clean);
  const threadId = await threads.start(agent);
  const share = 'a'.repeat(16);
  const blocks = new Map([['q', 'Files: one']]);
  const questions = (isOther: boolean) => [{ id: 'q', header: '', question: 'Which?', isOther, isSecret: false, options: [{ label: 'Red' }] }];
  const base = { threadId, turnId: 'turn-thread-1', itemId: 'item' };
  for (const [index, given] of [['Red'], ['my own'], []].entries()) {
    ask(index + 1, 'item/tool/requestUserInput', { ...base, questions: questions(true) });
    await threads.answer(threadId, `${index + 1}-0`, { answers: { q: given }, shares: { q: share } }, blocks);
    assert.deepEqual(responses.at(-1), [index + 1, { answers: { q: { answers: [...given, 'Files: one'] } } }]);
  }
  ask(4, 'item/tool/requestUserInput', { ...base, questions: questions(false) });
  await assert.rejects(threads.answer(threadId, '4-0', { answers: { q: ['Red'] }, shares: { q: share } }, blocks), /Answer every question/);
});

test('what the page can\'t show in full or allow once stays in the terminal', async t => {
  const { threads, ask, emit, exit, clean } = await setup();
  t.after(clean);
  const threadId = await threads.start(agent);
  const base = { threadId, turnId: 'turn-thread-1', itemId: 'item' };
  emit('item/started', { threadId, item: { type: 'fileChange', id: 'item', changes: [{ path: 'a', kind: { type: 'add' }, diff: '+' }] } });
  ask(1, 'item/tool/requestUserInput', { ...base, questions: [{ id: 'q', question: 'Key?', isSecret: true, options: null }] });
  ask(2, 'item/fileChange/requestApproval', { ...base, grantRoot: '/orchard' });
  ask(3, 'item/fileChange/requestApproval', { ...base, itemId: 'unknown' });
  ask(4, 'item/commandExecution/requestApproval', { ...base, kind: 'writeStdin', command: 'y' });
  ask(5, 'item/commandExecution/requestApproval', { ...base, command: 'x'.repeat(20_001) });
  ask(8, 'item/commandExecution/requestApproval', { ...base, command: 'ls', additionalPermissions: { network: { enabled: true } } });
  ask(6, 'item/permissions/requestApproval', { ...base, permissions: {} });
  assert.equal(threads.list()[0].asks, undefined);
  ask(7, 'item/commandExecution/requestApproval', { ...base, command: 'ls' });
  assert.equal(threads.list()[0].asks?.length, 1);
  emit('turn/completed', { threadId, turn: { id: 'turn-thread-1', status: 'completed' } });
  assert.equal(threads.list()[0].asks, undefined);
  exit();
  await assert.rejects(threads.answer(threadId, '7-0', { allow: true }), /already answered/);
});

test('a reply starts the next turn of a resting thread only', async t => {
  const { threads, emit, sent, clean } = await setup();
  t.after(clean);
  const id = await threads.start(agent);
  await assert.rejects(threads.reply(id, 'Proceed.'), /went on/);
  emit('turn/completed', { threadId: id, turn: { id: 'turn-thread-1', status: 'completed' } });
  const first = threads.reply(id, '--say "hi"\nnow');
  await assert.rejects(threads.reply(id, 'Proceed.'), /went on/);
  await first;
  assert.deepEqual(sent.at(-1), ['turn/start', { threadId: id, input: [{ type: 'text', text: '--say "hi"\nnow', text_elements: [] }] }]);
  assert.equal(threads.list()[0].state, 'working');
  emit('turn/completed', { threadId: id, turn: { id: 'turn-thread-1', status: 'completed' } });
  // A terminal shares the thread, so both sides can go on in it.
  await threads.handOver(threads.list()[0]);
  await threads.reply(id, 'Proceed.');
  assert.deepEqual([threads.list()[0].state, threads.list()[0].terminal], ['working', true]);
});

test('an ended session that opens in a terminal is followed again', async t => {
  const { threads, emit, sent, line, clean } = await setup();
  t.after(clean);
  await threads.handOver({ id: 'old', cwd: '/orchard', name: 'orchard-7' });
  assert.deepEqual(sent, [['thread/resume', { threadId: 'old' }]]);
  assert.deepEqual([(await line('old')).event, (await line('old')).terminal], ['waiting', true]);
  emit('turn/completed', { threadId: 'old', turn: { id: 'continuing', status: 'completed' } });
  await threads.reply('old', 'Proceed.');
  assert.equal(threads.list()[0].state, 'working');
});

test('a thread that is stopped after its terminal closed is no longer held by it', async t => {
  for (const closed of [true, false]) {
    const { threads, emit, line, clean } = await setup();
    t.after(clean);
    const id = await threads.start(agent);
    await threads.handOver(threads.list()[0]);
    emit('turn/completed', { threadId: id, turn: { id: `turn-${id}`, status: 'completed' } });
    await threads.stop(id, closed);
    assert.deepEqual([(await line(id)).event, (await line(id)).terminal], ['ended', !closed]);
  }
});

test('one that Codex can not follow again stays with its terminal', async t => {
  const { threads, line, clean } = await setup({ fail: 'thread/resume' });
  t.after(clean);
  await threads.handOver({ id: 'old', cwd: '/orchard', name: 'orchard-7' });
  assert.deepEqual([threads.list(), (await line('old')).event, (await line('old')).terminal], [[], 'ended', true]);
});

const command = (id: string, more: object = {}) => ({ type: 'commandExecution', id, source: 'unifiedExecStartup', status: 'inProgress',
  command: `pwsh.exe -Command 'make  ${id}'`, commandActions: [{ type: 'unknown', command: `make  ${id}` }], exitCode: null, startedAtMs: 5000, ...more });
const activity = (kind: string, more: object = {}) => ({ type: 'subAgentActivity', id: `${kind}-1`, kind, agentThreadId: 'child', agentPath: '/root/timer', startedAtMs: 4900, ...more });

test('commands and subagents that outlive the turn are followed to their end', async () => {
  const { threads, emit, lines, clean } = await setup();
  const id = await threads.start(agent);
  const item = (method: string, item: object, threadId = id) => emit(`item/${method}`, { threadId, turnId: 'turn-thread-1', item });
  const work = () => threads.list()[0].work!.map(({ id, kind, type, description, result }) => [id, kind, type, description, result]);
  assert.deepEqual(work(), []);
  item('started', command('one'));
  item('started', command('two'));
  item('started', command('shell', { source: 'userShell' }));
  item('started', activity('started'));
  // A new subagent is idle for a moment before its first turn.
  for (const type of ['idle', 'active']) emit('thread/status/changed', { threadId: 'child', status: { type, activeFlags: [] } });
  item('completed', command('one', { status: 'completed', exitCode: 0 }));
  item('started', command('inner'), 'child');
  // In a turn nobody knows which command the turn waits for.
  assert.deepEqual(work(), [['child', 'subagent', 'timer', undefined, undefined]]);
  emit('turn/completed', { threadId: id, turn: { id: 'turn-thread-1', status: 'completed' } });
  assert.deepEqual(work(), [['two', 'command', undefined, 'make two', undefined], ['child', 'subagent', 'timer', undefined, undefined]]);
  assert.deepEqual([threads.busy(), threads.running().length], [true, 1]);
  item('completed', command('two', { status: 'failed', exitCode: 1, completedAtMs: 6000 }));
  item('completed', activity('completed', { completedAtMs: 7000 }));
  assert.deepEqual(threads.list()[0].work!.map(item => [item.result, item.endedAt]), [['failed', 6000], ['finished', 7000]]);
  assert.deepEqual([threads.busy(), threads.running().length], [false, 0]);
  // What it ran stays out of the event lines.
  await threads.stop(id);
  assert.doesNotMatch(JSON.stringify(await lines(id)), /make|timer/);
  await clean();
});

test('a rejoined thread keeps what it still runs', async () => {
  const items = [command('one', { status: 'completed', exitCode: 0, completedAtMs: 5100 }), command('two'), activity('started'),
    activity('started', { agentThreadId: 'lost', agentPath: '/root/lost' }),
    { type: 'collabAgentToolCall', id: 'c', tool: 'wait', agentsStates: { third: { status: 'errored' } } }];
  const rejoin = async (options: Parameters<typeof setup>[0]) => {
    const codex = await setup({ loaded: ['one'], ...options });
    await codex.threads.recover([{ host: 'codex', id: 'one', event: 'working', at: 4000, turnAt: 5500, cwd: '/orchard', name: 'orchard-7' }]);
    const work = codex.threads.list()[0].work;
    await codex.clean();
    return work?.map(item => [item.id, item.result]);
  };
  assert.deepEqual(await rejoin({ items, children: { child: 'active' } }),
    [['one', 'finished'], ['two', undefined], ['child', undefined], ['lost', 'unknown'], ['third', 'failed']]);
  // Asked again after its end, in both forms that tell it.
  const more = [activity('started'), activity('completed'), activity('interacted')];
  const state = (status: string) => ({ type: 'collabAgentToolCall', id: `c-${status}`, tool: 'wait', agentsStates: { child: { status } } });
  for (const items of [more, [state('completed'), state('running')]]) {
    assert.deepEqual(await rejoin({ items, children: { child: 'active' } }), [['child', undefined]]);
    assert.deepEqual(await rejoin({ items }), [['child', 'unknown']]);
  }
  // An app-server that leaves the items out does not tell what runs.
  assert.equal(await rejoin({}), undefined);
});

test('a subagent runs until Codex says otherwise, and how it ended can come later', async () => {
  const { threads, emit, clean } = await setup({ loaded: ['one'], items: [activity('started')], unread: { times: 5, answered: false } });
  await threads.recover([{ host: 'codex', id: 'one', event: 'working', at: 4000, turnAt: 5500, cwd: '/orchard', name: 'orchard-7' }]);
  const result = () => { const [item] = threads.list()[0].work!; return [item.endedAt, item.result]; };
  assert.deepEqual(result(), [undefined, undefined]);
  for (let tries = 0; result()[1] === undefined && tries < 200; tries++) await setTimeout(10);
  assert.deepEqual(result(), [5000, 'unknown']);
  const item = (state: string) => emit('item/completed', { threadId: 'one', item: { type: 'collabAgentToolCall', id: 'c', tool: 'wait', agentsStates: { child: { status: state } } } });
  item('errored');
  item('completed');
  assert.deepEqual(result(), [5000, 'failed']);
  for (const type of ['active', 'systemError']) emit('thread/status/changed', { threadId: 'child', status: { type } });
  assert.deepEqual(result(), [5000, 'unknown']);
  await clean();
});

test('a subagent that Codex knows nothing of is over after a few answers', async () => {
  const unread = { times: 1000, answered: true };
  const { threads, sent, clean } = await setup({ loaded: ['one'], items: [activity('started')], unread });
  await threads.recover([{ host: 'codex', id: 'one', event: 'working', at: 4000, turnAt: 5500, cwd: '/orchard', name: 'orchard-7' }]);
  const item = () => threads.list()[0].work![0];
  assert.equal(item().result, undefined);
  for (let tries = 0; item().result === undefined && tries < 200; tries++) await setTimeout(10);
  assert.deepEqual([item().result, sent.filter(([method]) => method === 'thread/read').length], ['unknown', 3]);
  await clean();
});

test('a thread without a prompt or a model waits for its first message', async () => {
  const { threads, sent, clean } = await setup();
  const id = await threads.start({ cwd: '/orchard', prompt: '', name: 'orchard: New session' });
  assert.deepEqual(sent, [['thread/start', { cwd: '/orchard' }], ['thread/name/set', { threadId: id, name: 'orchard: New session' }]]);
  assert.deepEqual([threads.list()[0].state, threads.list()[0].blank], ['finished', true]);
  assert.ok(Threads.rests(threads.list()[0]) && !threads.busy());
  await threads.reply(id, 'Prune');
  assert.deepEqual([threads.list()[0].state, threads.list()[0].blank], ['working', undefined]);
  await threads.start({ cwd: '/orchard', prompt: 'Prune', name: 'orchard: Prune' });
  assert.deepEqual(sent.at(-1), ['turn/start', { threadId: 'thread-2', input: [{ type: 'text', text: 'Prune', text_elements: [] }] }]);
  await clean();
});

test('a thread takes a model and an effort on their own', async () => {
  for (const choice of [{ model: 'gpt-x' }, { effort: 'low' }, { model: 'gpt-x', effort: 'low' }] as { model?: string; effort?: string }[]) {
    const { threads, sent, emit, clean } = await setup();
    const threadId = await threads.start({ cwd: '/orchard', prompt: 'Prune', name: 'orchard: Prune', ...choice });
    assert.deepEqual(sent[0], ['thread/start', { cwd: '/orchard', ...choice.model && { model: choice.model } }]);
    const input = [{ type: 'text', text: 'Prune', text_elements: [] }];
    assert.deepEqual(sent.at(-1), ['turn/start', { threadId, ...choice, input }]);
    // Codex keeps both for later turns.
    emit('turn/completed', { threadId, turn: { id: `turn-${threadId}`, status: 'completed' } });
    await threads.reply(threadId, 'Prune');
    assert.deepEqual(sent.at(-1), ['turn/start', { threadId, input }]);
    await clean();
  }
});

test('instructions go beside the prompt, also for an empty thread', async () => {
  for (const prompt of ['Prune', '']) {
    const { threads, sent, clean } = await setup();
    const threadId = await threads.start({ cwd: '/orchard', prompt, name: 'orchard: x', instructions: 'Standing' });
    assert.deepEqual(sent[0], ['thread/start', { cwd: '/orchard', developerInstructions: 'Standing' }]);
    if (prompt) assert.deepEqual(sent.at(-1), ['turn/start', { threadId, input: [{ type: 'text', text: prompt, text_elements: [] }] }]);
    await clean();
  }
});

test('the start of a prompt stays out of the files, and Codex gives it back', async () => {
  const secret = 'orchard: Token abc123 fails';
  const first = await setup();
  const id = await first.threads.start({ cwd: '/orchard', prompt: 'Token abc123 fails', name: secret });
  assert.equal(first.threads.list()[0].name, secret);
  await first.threads.handOver({ id, name: secret, cwd: '/orchard' });
  assert.deepEqual([...new Set((await first.lines(id)).map(item => item.name))], ['orchard: Codex session']);
  await first.clean();
  const back = (name: string, more: object) => {
    const server = { hold() {}, on() {}, onExit() {}, onRequest() {}, request: async (method: string) => {
      if (method === 'thread/loaded/list') return { data: ['one'] };
      if ('error' in more) throw new CodexError('no rollout found');
      return { thread: { id: 'one', cwd: '/orchard', status: { type: 'idle' }, ...more } };
    } };
    const threads = new Threads(async () => server as never, first.directory);
    return { threads, done: threads.recover([{ host: 'codex', id: 'one', event: 'started', at: 1, name, cwd: '/orchard' }]) };
  };
  const named = back('orchard: Codex session', { name: secret, turns: [{ id: 't', status: 'completed', items: [] }] });
  await named.done;
  assert.deepEqual([named.threads.list()[0].name, named.threads.list()[0].blank], [secret, undefined]);
  // Someone gave an issue's thread another name, which must not cost it its issue.
  const other = back('orchard-7', { name: 'orchard: x', turns: [] });
  await other.done;
  assert.equal(other.threads.list()[0].name, 'orchard-7');
  const empty = back('orchard: New session', { name: 'orchard: New session', turns: [] });
  await empty.done;
  assert.equal(empty.threads.list()[0].blank, true);
  const lost = back('orchard: New session', { error: true });
  await lost.done;
  assert.deepEqual(lost.threads.list(), []);
  assert.equal((await first.lines('one')).at(-1).event, 'ended');
  await rm(first.directory, { recursive: true, force: true });
});

test('leaving for the next dashboard stops no agent, also one that is being started', async t => {
  const { threads, sent, line, directory, clean } = await setup();
  t.after(clean);
  const starting = threads.start(agent);
  await threads.leave();
  const id = await starting;
  assert.ok(sent.some(([method]) => method === 'turn/start'));
  assert.ok(!sent.some(([method]) => ['turn/interrupt', 'thread/unsubscribe'].includes(method)));
  assert.equal((await line(id)).event, 'working');
  await assert.rejects(threads.start(agent), /stopping/);
  // The next one finds it where it was.
  const next = fake({ loaded: [id] });
  const after = new Threads(async () => next.server, directory, () => 6000, 20);
  await after.recover([{ host: 'codex', event: 'working', at: 1, id, cwd: agent.cwd, name: agent.name }]);
  assert.deepEqual(after.list().map(row => [row.id, row.turn]), [[id, 'continuing']]);
  await after.leave();
});
