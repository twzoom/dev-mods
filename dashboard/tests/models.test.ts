import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adapters, type Adapter, type Context, type Found } from '../server/agents.ts';
import { claudeModels, codexModels, isChoice, ModelReader, MODELS_REQUEST } from '../server/models.ts';
import { sampleModels } from '../server/sample.ts';
import { fit, levels } from '../choice.ts';
import type { ToolId } from '../types.ts';

const found: Found = { path: '/bin/x', version: '1.0.0', install: 'native' };
const answer = (models: unknown) => `not json\n{"type":"system"}\n${JSON.stringify({ type: 'control_response',
  response: { subtype: 'success', request_id: 'models', response: { models } } })}\n`;
const rows = [
  { value: 'default', displayName: 'Default', supportsEffort: true, supportedEffortLevels: ['low'] },
  { value: 'opus', displayName: 'Opus', supportsEffort: true, supportedEffortLevels: ['low', 'max', 'Odd one'] },
  { value: '--bad', displayName: 'Bad' }, null, { value: 'old' },
];
const opus = { id: 'opus', name: 'Opus', efforts: ['low', 'max'] };

test('models from the answers of the CLIs', async () => {
  assert.deepEqual(claudeModels(answer(rows)), [opus, { id: 'old', name: 'old', efforts: [] }]);
  for (const output of ['', answer(undefined), answer([rows[0]])]) assert.throws(() => claudeModels(output), /did not list its models/);
  const asked: unknown[] = [];
  const pages: Record<string, unknown> = {
    first: { data: [{ model: 'gpt-a', displayName: 'GPT A', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }] },
      { model: 'gpt-secret', hidden: true }], nextCursor: 'two' },
    two: { data: [{ model: 'gpt-b' }], nextCursor: null },
  };
  assert.deepEqual(await codexModels(async (method, params) => { asked.push([method, params]); return pages[(params as { cursor?: string }).cursor ?? 'first']; }),
    [{ id: 'gpt-a', name: 'GPT A', efforts: ['low', 'ultra'] }, { id: 'gpt-b', name: 'gpt-b', efforts: [] }]);
  assert.deepEqual(asked, [['model/list', {}], ['model/list', { cursor: 'two' }]]);
  for (const odd of [undefined, {}, { data: [] }]) await assert.rejects(codexModels(async () => odd), /did not list its models/);
});

test('claude is asked for its models without a prompt or settings', async () => {
  const claude = adapters('.', () => { throw new Error('no app-server'); }).find(adapter => adapter.id === 'claude')!;
  const calls: { command: string[]; input?: string }[] = [];
  const read = (exitCode: number) => claude.models!(found, { run: async (command, _env, input) => {
    calls.push({ command, input });
    return { stdout: answer(rows), stderr: '', exitCode };
  } } as Context);
  assert.deepEqual((await read(0))[0], opus);
  assert.equal(calls[0].input, MODELS_REQUEST);
  for (const flag of ['--setting-sources=', '--no-session-persistence']) assert.ok(calls[0].command.includes(flag));
  await assert.rejects(read(1), /claude exited 1/);
});

test('models are read when due', async t => {
  const told = t.mock.method(console, 'error', () => {});
  const state = { now: 0, busy: true, fail: '', calls: [] as string[] };
  const tools: Partial<Record<ToolId, { found?: Found; on: boolean }>> = { claude: { found, on: true }, codex: { found, on: false } };
  const reader = new ModelReader({
    adapters: (['claude', 'codex'] as const).map(id => ({ id, models: async () => {
      state.calls.push(id);
      if (state.fail) throw new Error(state.fail);
      return [opus, { id: 'haiku', name: 'Haiku', efforts: ['low'] }];
    } })) as unknown as Adapter[],
    context: {} as Context, updates: { get busy() { return state.busy; }, tool: id => tools[id] }, now: () => state.now,
  });
  const read = async () => { reader.refresh(); await reader.idle(); return reader.state(); };
  assert.deepEqual([await read(), state.calls], [{}, []]);
  assert.equal(reader.refuses('claude', { model: 'gone' }), undefined);
  state.busy = false;
  assert.deepEqual(Object.keys(await read()), ['claude']);
  assert.match(reader.refuses('claude', { model: 'gone' })!, /^Claude doesn't offer the model gone/);
  assert.match(reader.refuses('claude', { model: 'haiku', effort: 'max' })!, /the effort max for haiku/);
  assert.match(reader.refuses('claude', { effort: 'max' })!, /the effort max/);
  for (const choice of [{}, { model: 'opus', effort: 'max' }, { effort: 'low' }]) assert.equal(reader.refuses('claude', choice), undefined);
  state.now += 59 * 60_000;
  await read();
  assert.equal(state.calls.length, 1);
  tools.claude = { found: { ...found, version: '1.0.1' }, on: true };
  state.fail = 'offline\nmore';
  assert.deepEqual(await read(), { claude: { options: [], problem: 'offline' } });
  assert.equal(reader.refuses('claude', { model: 'gone' }), undefined);
  state.now += 4 * 60_000;
  await read();
  assert.equal(state.calls.length, 2);
  state.now += 60_000;
  await read();
  assert.deepEqual([state.calls.length, told.mock.callCount()], [3, 1]);
  state.fail = '';
  state.now += 5 * 60_000;
  assert.equal((await read()).claude!.options.length, 2);
  state.now += 60 * 60_000;
  reader.close();
  await read();
  assert.equal(state.calls.length, 4);
});

test('only what is offered fits', () => {
  const models = sampleModels.codex;
  assert.deepEqual([levels(models.options, 'gpt-sample').at(-1), levels(models.options), levels([]), levels(models.options, 'gone')],
    ['ultra', ['low', 'medium'], [], []]);
  assert.deepEqual(fit(models, { model: 'gpt-sample', effort: 'ultra' }), { model: 'gpt-sample', effort: 'ultra' });
  assert.deepEqual(fit(models, { model: 'gpt-sample-mini', effort: 'ultra' }), { model: 'gpt-sample-mini' });
  assert.deepEqual(fit(models, { model: 'gone', effort: 'low' }), { effort: 'low' });
  assert.deepEqual(fit(undefined, { model: 'gpt-sample', effort: 'low' }), {});
});

test('sample models', () => {
  for (const { options } of Object.values(sampleModels)) {
    assert.ok(options.length > 1);
    for (const { id, efforts } of options) assert.ok(efforts.every(effort => isChoice({ model: id, effort })));
    assert.ok(new Set(options.map(({ efforts }) => efforts.length)).size > 1);
  }
});
