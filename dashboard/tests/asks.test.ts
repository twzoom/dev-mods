import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Asks, check, describe } from '../server/asks.ts';
import type { AgentAsk } from '../types.ts';

const id = '0123456789abcdef';
const question = { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue' }] };
const sizes = { question: 'Which sizes?', multiSelect: true, options: [{ label: 'S' }, { label: 'M' }] };

async function setup(t: TestContext, patience = 5000) {
  const directory = await mkdtemp(join(tmpdir(), 'asks-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const folder = join(directory, 'asks');
  await mkdir(folder);
  const clock = { ahead: 0 };
  const asks = new Asks(directory, () => Date.now() + clock.ahead, patience);
  const offer = (tool: string, input: unknown, name = id, session = 'one', time = 1000) =>
    writeFile(join(folder, `${session}.${name}.ask`), JSON.stringify({ v: 1, id: name, session, tool, input, time }));
  /** What agent-events' hook does once the answer is there. */
  const hook = async (name = `one.${id}`) => {
    const answer = join(folder, `${name}.answer`);
    while (!await stat(answer).catch(() => undefined)) await new Promise(done => { setTimeout(done, 5); });
    await rename(answer, `${answer}.taken`);
    const data = JSON.parse(await readFile(`${answer}.taken`, 'utf8'));
    await rm(`${answer}.taken`);
    await rm(join(folder, `${name}.ask`));
    return data;
  };
  return { asks, folder, offer, hook, clock };
}

test('a question is shown and answered once', async t => {
  const { asks, folder, offer, hook } = await setup(t);
  assert.deepEqual(await asks.read(), new Map());
  await offer('AskUserQuestion', { questions: [question, sizes] });
  assert.deepEqual((await asks.read()).get('one'), [{ id, at: 1000, kind: 'question', questions: [
    { id: 'Which color?', question: 'Which color?', header: 'Color', multi: false, other: true, options: question.options },
    { id: 'Which sizes?', question: 'Which sizes?', header: undefined, multi: true, other: true, options: sizes.options }] }]);
  for (const answers of [{}, { 'Which color?': ['Red'] }, { 'Which color?': ['Red', 'Blue'], 'Which sizes?': ['S'] },
    { 'Which color?': ['Red'], 'Which sizes?': ['mine', 'other'] }, { 'Which color?': [' '], 'Which sizes?': ['S'] }] as Record<string, string[]>[]) {
    await assert.rejects(asks.answer('one', id, { answers }), /Answer every question/);
  }
  await assert.rejects(asks.answer('two', id, { answers: {} }), /already answered/);
  const answers = { 'Which color?': ['a "teal" one'], 'Which sizes?': ['S', 'mine'] };
  const [data, , second] = await Promise.all([hook(), asks.answer('one', id, { answers }),
    asks.answer('one', id, { answers }).catch(error => error.message)]);
  assert.deepEqual(data, { answers: { 'Which color?': 'a "teal" one', 'Which sizes?': 'S, mine' } });
  assert.match(second as string, /already answered/);
  assert.deepEqual(await readdir(folder), []);
  assert.deepEqual(await asks.read(), new Map());
});

test('files go with an answer', async t => {
  const { asks, offer, hook } = await setup(t);
  const [color, size] = [question.question, sizes.question];
  const share = 'a'.repeat(16);
  const blocks = new Map([[color, 'Files: one'], [size, 'Files: two']]);
  const give = async (answers: Record<string, string[]>) => {
    await offer('AskUserQuestion', { questions: [question, sizes] });
    await asks.read();
    const [data] = await Promise.all([hook(), asks.answer('one', id, { answers, shares: { [color]: share, [size]: share } }, blocks)]);
    // The hook's next offer has another ID in real life.
    await asks.read();
    return [data.answers[color], data.answers[size]];
  };
  assert.deepEqual(await give({ [color]: ['Red'], [size]: ['S', 'mine'] }), ['Red\n\nFiles: one', 'S, mine\n\nFiles: two']);
  assert.deepEqual(await give({ [color]: ['my own'], [size]: [] }), ['my own\n\nFiles: one', 'Files: two']);

  const ask: AgentAsk = { id, at: 1, kind: 'question', questions: [
    { id: 'a', question: 'A?', multi: false, other: true, options: [{ label: 'x' }, { label: 'y' }] },
    { id: 'b', question: 'B?', multi: false, other: false, options: [{ label: 'x' }] }] };
  check(ask, { answers: { a: [], b: ['x'] }, shares: { a: share } });
  for (const [answers, shares] of [[{ a: ['x', 'y'], b: ['x'] }, { a: share }], [{ a: ['x'], b: ['x'] }, { b: share }],
    [{ a: ['x'], b: [] }, { b: share }], [{ a: ['x'], b: ['x'] }, { c: share }], [{ a: [], b: ['x'] }, {}], [{ b: ['x'] }, { a: share }],
  ] as [Record<string, string[]>, Record<string, string>][]) {
    assert.throws(() => check(ask, { answers, shares }), /Answer every question/, JSON.stringify([answers, shares]));
  }
});

test('a permission prompt shows the whole call', async t => {
  const { asks, offer, hook } = await setup(t);
  await offer('Bash', { command: 'rm -r build', description: 'Clean up', dangerouslyDisableSandbox: true });
  const other = 'f'.repeat(16);
  await offer('Bash', { command: 'x'.repeat(30_000) }, other);
  const [ask, ...more] = (await asks.read()).get('one') as (AgentAsk & { kind: 'permission' })[];
  assert.deepEqual([ask.tool, ask.text, ask.reason, more.length], ['Bash', 'rm -r build\ndangerouslyDisableSandbox: true', 'Clean up', 0]);
  await assert.rejects(asks.answer('one', id, { answers: {} }), /asks for a permission/);
  const [data] = await Promise.all([hook(), asks.answer('one', id, { allow: false, reason: 'Not now' })]);
  assert.deepEqual(data, { allow: false, reason: 'Not now' });
});

test('a description is part of the call unless it only comments on a command', async t => {
  const { asks, offer } = await setup(t);
  const long = 'y'.repeat(1001);
  const inputs: [string, object, string, string?][] = [
    ['mcp__issues__create', { title: 'x', description: long }, `title: x\ndescription: ${long}`],
    ['mcp__run__job', { description: { run: 'rm' } }, 'description: {\n  "run": "rm"\n}'],
    ['Bash', { command: 'ls', description: long }, `ls\ndescription: ${long}`],
    ['PowerShell', { command: 'ls', description: 'List' }, 'ls', 'List'],
  ];
  for (const [index, [tool, input]] of inputs.entries()) await offer(tool, input, String(index).repeat(16), 'one', index);
  const shown = (await asks.read()).get('one') as (AgentAsk & { kind: 'permission' })[];
  assert.deepEqual(shown.map(ask => [ask.text, ask.reason]), inputs.map(([, , text, reason]) => [text, reason]));
});

test('a prompt that is over stays gone and takes no answer', async t => {
  const { asks, folder, offer } = await setup(t);
  const later = 'b'.repeat(16);
  await offer('Bash', { command: 'ls' });
  await writeFile(join(folder, `one.${later}.ask`), JSON.stringify({ v: 1, id: later, session: 'one', agent: 'sub', tool: 'Bash', input: { command: 'pwd' }, time: 2000 }));
  assert.equal((await asks.read()).get('one')?.length, 2);
  const [ask, ...more] = (await asks.read((session, item) => session === 'one' && !item.sub)).get('one')!;
  assert.deepEqual([ask.id, ask.sub, more.length], [later, true, 0]);
  assert.equal((await asks.read()).get('one')?.length, 1);
  await assert.rejects(asks.answer('one', id, { allow: false }), /already answered/);
  assert.equal((await readdir(folder)).length, 2);
});

test('hidden characters and every field of a tool call show', () => {
  assert.equal(describe({ command: 'ls\r\n\u202egnp\u0007 é', timeout: 5 }), 'ls\n\\u{202e}gnp\\u{7} é\ntimeout: 5');
  assert.equal(describe({ file_path: 'a.txt', old_string: 'one\ntwo', new_string: 'three', replace_all: true }),
    'a.txt\n-one\n-two\n+three\nreplace_all: true');
  assert.equal(describe({ url: 'https://example.test', args: { deep: [1] } }), 'url: https://example.test\nargs: {\n  "deep": [\n    1\n  ]\n}');
});

test('an answer that nobody takes is withdrawn and can be given again', async t => {
  const { asks, folder, offer, hook } = await setup(t, 100);
  await offer('Bash', { command: 'ls' });
  await asks.read();
  await assert.rejects(asks.answer('one', id, { allow: true }), /did not take the answer/);
  assert.deepEqual(await readdir(folder), [`one.${id}.ask`]);
  assert.equal((await asks.read()).size, 1);
  await Promise.all([hook(), asks.answer('one', id, { allow: true })]);
  // The terminal answered first: the hook ends without looking for an answer.
  await offer('Bash', { command: 'pwd' }, 'a'.repeat(16));
  await asks.read();
  await rm(join(folder, `one.${'a'.repeat(16)}.ask`));
  await assert.rejects(asks.answer('one', 'a'.repeat(16), { allow: true }), /already answered/);
  assert.deepEqual(await readdir(folder), []);
});

test('a file that nobody touches is hidden, then removed', async t => {
  const { asks, folder, offer, clock } = await setup(t);
  await offer('Bash', { command: 'ls' });
  await asks.read();
  clock.ahead = 11_000;
  assert.equal((await asks.read()).size, 0);
  await assert.rejects(asks.answer('one', id, { allow: true }), /already answered/);
  // Awake again after a sleep of the machine, the hook touches it.
  await utimes(join(folder, `one.${id}.ask`), new Date(), new Date(Date.now() + 11_000));
  assert.equal((await asks.read()).size, 1);
  clock.ahead += 11_000;
  await asks.read();
  clock.ahead += 61_000;
  await asks.read();
  assert.deepEqual(await readdir(folder), []);
});

test('files that are not a prompt are left to the terminal', async t => {
  const { asks, folder, offer } = await setup(t);
  await writeFile(join(folder, 'notes.txt'), 'mine');
  await writeFile(join(folder, `one.${id}.ask`), '{');
  await offer('AskUserQuestion', { questions: [question, question] }, 'a'.repeat(16));
  await offer('AskUserQuestion', { questions: [{ question: 'x' }] }, 'b'.repeat(16));
  await offer('Bash', {}, 'c'.repeat(16));
  // Still told apart from a session that asks nothing.
  assert.deepEqual([...await asks.read()], [['one', []]]);
  assert.equal((await readdir(folder)).length, 5);
});
