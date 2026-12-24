import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Launches } from '../server/launches.ts';

const start = Date.parse('2026-01-01T10:00:00.000Z');
const stamp = (seconds: number) => new Date(start + seconds * 1000).toISOString();
const at = (seconds: number) => start + seconds * 1000;

const call = (seconds: number, id: string, name: string, input: object) =>
  ({ type: 'assistant', timestamp: stamp(seconds), message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (seconds: number, id: string, toolUseResult: unknown, more: object = {}) =>
  ({ type: 'user', timestamp: stamp(seconds), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'text', ...more }] }, toolUseResult });
const notice = (id: string, status: string | undefined, use = `call-${id}`) => `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>${use}</tool-use-id>\n`
  + `${status ? `<status>${status}</status>\n` : ''}<summary>Something ended <status>failed</status></summary>\n</task-notification>`;
const queued = (seconds: number, content: string) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(seconds), content });
const told = (seconds: number, content: string) =>
  ({ type: 'user', timestamp: stamp(seconds), origin: { kind: 'task-notification' }, message: { content } });
const agent = (seconds: number, id: string) => [
  call(seconds, `call-${id}`, 'Agent', { description: 'Look at  the map', subagent_type: 'py-flow:reviewer', prompt: 'private' }),
  result(seconds + 1, `call-${id}`, { isAsync: true, status: 'async_launched', agentId: id })];
const shell = (seconds: number, id: string) => [
  call(seconds, `call-${id}`, 'Bash', { command: 'make', description: 'Build the map' }), result(seconds + 1, `call-${id}`, { backgroundTaskId: id })];

async function setup(t: import('node:test').TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-launches-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'one.jsonl');
  const launches = new Launches();
  const write = (...lines: object[]) => appendFile(path, lines.map(line => JSON.stringify(line) + '\n').join(''));
  const read = async () => (await launches.read([path])).get(path);
  const subagent = async (id: string, meta: object, seconds: number) => {
    const folder = join(directory, 'one', 'subagents');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `agent-${id}.meta.json`), JSON.stringify(meta));
    await writeFile(join(folder, `agent-${id}.jsonl`), '{}\n');
    await utimes(join(folder, `agent-${id}.jsonl`), at(seconds) / 1000, at(seconds) / 1000);
  };
  return { path, launches, write, read, subagent };
}

test('launches and their ends are read as the transcript grows', async t => {
  const { write, read } = await setup(t);
  await write(...agent(0, 'a1'), ...shell(2, 'b1'), ...shell(4, 'b2'));
  assert.deepEqual(await read(), [
    { id: 'a1', toolUseId: 'call-a1', kind: 'subagent', type: 'py-flow:reviewer', description: 'Look at the map', startedAt: at(0), activeAt: undefined },
    { id: 'b1', toolUseId: 'call-b1', kind: 'command', type: undefined, description: 'Build the map', startedAt: at(2) },
    { id: 'b2', toolUseId: 'call-b2', kind: 'command', type: undefined, description: 'Build the map', startedAt: at(4) }]);
  await write(queued(10, notice('b1', 'failed')), told(12, notice('b1', 'failed')), told(20, notice('a1', 'completed')),
    call(21, 'stop', 'TaskStop', { task_id: 'b2' }), result(22, 'stop', { message: 'Stopped', task_id: 'b2' }));
  assert.deepEqual((await read())?.map(item => [item.id, item.result, item.endedAt]), [
    ['a1', 'finished', at(20)], ['b1', 'failed', at(10)], ['b2', 'stopped', at(22)]]);
});

test('a message can run a finished subagent again', async t => {
  const { write, read, subagent } = await setup(t);
  await subagent('a1', { agentType: 'py-flow:reviewer', finished: true }, 45);
  await write(...agent(0, 'a1'), queued(10, notice('a1', 'completed')),
    call(30, 'send', 'SendMessage', { to: 'a1' }), result(31, 'send', { success: true, resumedAgentId: 'a1', revivedAgentId: 'a1' }));
  const [again] = (await read())!;
  assert.deepEqual([again.startedAt, again.endedAt, again.result, again.activeAt], [at(31), undefined, undefined, at(45)]);
  // The first run's notice comes late, and then the second one ends.
  await write(told(32, notice('a1', 'completed')));
  assert.equal((await read())![0].endedAt, undefined);
  await write(queued(60, notice('a1', 'killed', 'send')));
  assert.deepEqual((await read())!.map(item => [item.endedAt, item.result]), [[at(60), 'stopped']]);
});

test('a subagent the turn waits for ends with its result', async t => {
  const { write, read, subagent } = await setup(t);
  await subagent('a7', { agentType: 'Explore', description: 'Find it', toolUseId: 'call-x' }, 3);
  await write(call(0, 'call-x', 'Agent', { prompt: 'private' }), call(0, 'call-y', 'Agent', { prompt: 'private' }));
  const [first, second] = (await read())!;
  assert.deepEqual([first.id, first.type, first.description, first.activeAt, first.endedAt], ['a7', 'Explore', 'Find it', at(3), undefined]);
  assert.equal(second.id, undefined);
  await write({ ...result(9, 'call-x', 'text') }, result(11, 'call-y', 'Error', { is_error: true }));
  assert.deepEqual((await read())!.map(item => [item.result, item.endedAt]), [['finished', at(9)], ['failed', at(11)]]);
});

test('the mark in a subagent\'s own file ends it when the notice is missing', async t => {
  const { write, read, subagent } = await setup(t);
  await write(...agent(0, 'a1'));
  await subagent('a1', { finished: true }, 40);
  assert.deepEqual((await read())!.map(item => [item.result, item.endedAt]), [['finished', at(40)]]);
});

test('text that only quotes a notice ends nothing', async t => {
  const { write, read } = await setup(t);
  await write(...agent(0, 'a1'), ...shell(2, 'b1'),
    result(5, 'other', { stdout: notice('a1', 'completed') }, { content: notice('a1', 'completed') }),
    { type: 'user', timestamp: stamp(6), message: { content: notice('a1', 'completed') } },
    { ...told(7, notice('a1', 'completed')), isSidechain: true },
    queued(8, `<agent-message from="a1">done ${notice('a1', 'completed')}</agent-message>`),
    { ...queued(9, notice('a1', 'completed')), operation: 'remove' },
    // A monitor's event has no status.
    queued(10, notice('b1', undefined).replace('<status>failed</status>', '')));
  assert.deepEqual((await read())!.map(item => item.endedAt), [undefined, undefined]);
});

test('a monitor is a launch, and an unknown status is still an end', async t => {
  const { write, read } = await setup(t);
  await write(call(0, 'watch', 'Monitor', { description: 'Watch CI', command: 'x' }), result(1, 'watch', { taskId: 'm1', persistent: false }),
    queued(9, notice('m1', 'vanished', 'watch')));
  assert.deepEqual((await read())!.map(({ kind, type, result, endedAt }) => [kind, type, result, endedAt]), [['other', 'monitor', 'unknown', at(9)]]);
});

test('the end of what no line launched is kept, the last one', async t => {
  const { write, read } = await setup(t);
  await write(...agent(0, 'a1'), queued(5, notice('w1', 'completed')), queued(9, notice('w1', 'failed')));
  assert.deepEqual((await read())!.map(({ id, kind, startedAt, endedAt, result, endOnly }) => [id, kind, startedAt, endedAt, result, endOnly]),
    [['a1', 'subagent', at(0), undefined, undefined, undefined], ['w1', 'other', at(9), at(9), 'failed', true]]);
});

test('a line that is still being written counts once it is whole', async t => {
  const { path, write, read } = await setup(t);
  await write(...shell(0, 'b1'));
  const end = JSON.stringify(queued(9, notice('b1', 'completed'))) + '\n';
  await appendFile(path, end.slice(0, 80));
  assert.equal((await read())![0].endedAt, undefined);
  await appendFile(path, end.slice(80));
  assert.equal((await read())![0].endedAt, at(9));
});

test('two reads at once take each line once', async t => {
  const { path, launches, write } = await setup(t);
  await write(...agent(0, 'a1'));
  await launches.read([path]);
  await write(queued(5, notice('a1', 'completed')), ...shell(6, 'b1'));
  const both = await Promise.all([launches.read([path]), launches.read([path])]);
  assert.deepEqual(both[0].get(path), both[1].get(path));
  assert.deepEqual(both[1].get(path)!.map(item => item.endedAt), [at(5), undefined]);
});

test('a missing transcript is not an empty one, and a replaced one is read again', async t => {
  const { path, write, read } = await setup(t);
  assert.equal(await read(), undefined);
  await writeFile(path, '');
  assert.deepEqual(await read(), []);
  await write(...shell(0, 'b1'), ...shell(2, 'b2'));
  assert.equal((await read())!.length, 2);
  await writeFile(path, JSON.stringify({ type: 'user', timestamp: stamp(0) }) + '\n');
  assert.deepEqual(await read(), []);
});
