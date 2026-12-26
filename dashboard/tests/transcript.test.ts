import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { serve } from '../server/http.ts';
import { sampleRepos, sampleTranscripts } from '../server/sample.ts';
import { entriesOf, Follow } from '../server/transcript.ts';
import type { TranscriptPart } from '../types.ts';

const claude = (type: string, content: unknown, more = {}) => ({ type, timestamp: '2026-01-01T10:00:00Z', message: { role: type, content }, ...more });
const codex = (payload: object) => ({ type: 'response_item', timestamp: '2026-01-01T10:00:00Z', payload });
/** Without the key and the time, which every entry has. */
const bare = (line: unknown) => entriesOf(line, 7).map(({ key, at, ...entry }, index) => {
  assert.equal(key, `7:${index}`);
  assert.equal(at, Date.UTC(2026, 0, 1, 10));
  return entry;
});
const words = (part?: TranscriptPart) => part?.entries.map(entry => entry.text);

test('entries of a Claude transcript', () => {
  const cwd = 'C:\\code\\atlas';
  assert.deepEqual(bare(claude('assistant', [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: ' Done \n' }, { type: 'text', text: ' ' },
    { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: `${cwd}\\src\\map.py`, limit: 5 } }], { cwd })), [
    { kind: 'agent', text: 'Done' },
    { kind: 'call', call: 'a', tool: 'Read', about: 'src/map.py', text: `file_path: ${cwd}\\src\\map.py\nlimit: 5` }]);
  assert.deepEqual(bare(claude('assistant', [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'one\ntwo' } }])),
    [{ kind: 'call', call: 'b', tool: 'Bash', about: 'one', text: 'one\ntwo' }]);
  // A folder that only begins like the agent's own stays whole.
  const [near] = bare(claude('assistant', [{ type: 'tool_use', id: 'c', name: 'Read', input: { file_path: `${cwd}2\\a` } }], { cwd }));
  assert.equal(near.kind === 'call' && near.about, `${cwd}2\\a`);
  assert.deepEqual(bare(claude('user', [{ type: 'tool_result', tool_use_id: 'a', is_error: true, content: [{ type: 'text', text: 'no' }, { type: 'image', source: { data: 'AAAA' } }] }])),
    [{ kind: 'result', call: 'a', failed: true, text: 'no\n[image]' }]);
  assert.deepEqual(bare(claude('user', 'Work <system-reminder>hidden</system-reminder>')), [{ kind: 'owner', text: 'Work' }]);
  assert.deepEqual(bare(claude('user', '<command-message>x</command-message>\n<command-name>/work</command-name>\n<command-args>#12</command-args>')), [{ kind: 'owner', text: '/work #12' }]);
  assert.deepEqual(bare(claude('user', '<task-notification><summary>Review ended</summary></task-notification>')), [{ kind: 'note', text: 'Review ended' }]);
  // What arrives in the middle of a turn is an attachment.
  const queued = (prompt: unknown, more = {}) => ({ type: 'attachment', timestamp: '2026-01-01T10:00:00Z', attachment: { type: 'queued_command', prompt, ...more } });
  assert.deepEqual(bare(queued('Stop that')), [{ kind: 'owner', text: 'Stop that' }]);
  assert.deepEqual(bare(queued([{ type: 'text', text: 'Stop that' }, { type: 'image' }])), [{ kind: 'owner', text: 'Stop that' }]);
  assert.deepEqual(bare(queued('<task-notification><summary>Review ended</summary></task-notification>', { commandMode: 'task-notification' })), [{ kind: 'note', text: 'Review ended' }]);
  for (const line of [queued('x', { isMeta: true }), { ...queued('x'), isSidechain: true }, { type: 'attachment', attachment: { type: 'other', prompt: 'x' } }, { type: 'attachment' }]) assert.deepEqual(entriesOf(line, 0), []);
  assert.deepEqual(bare(claude('user', 'long', { isCompactSummary: true })), [{ kind: 'note', text: 'The conversation so far was summarized' }]);
  for (const line of [claude('user', 'x', { isMeta: true }), claude('assistant', [{ type: 'text', text: 'x' }], { isSidechain: true }), claude('system', 'x'),
    claude('user', '<local-command-stdout>x</local-command-stdout>'), { type: 'assistant' }, null, 3, []]) assert.deepEqual(entriesOf(line, 0), []);
});

test('entries of a Codex transcript', () => {
  const message = (role: string, text: string) => codex({ type: 'message', role, content: [{ type: 'x', text }] });
  assert.deepEqual(bare(message('assistant', 'Done')), [{ kind: 'agent', text: 'Done' }]);
  assert.deepEqual(bare(message('user', 'Work')), [{ kind: 'owner', text: 'Work' }]);
  for (const line of [message('developer', 'x'), message('user', '# AGENTS.md instructions for x'), message('user', '<environment_context>x</environment_context>'),
    codex({ type: 'reasoning', summary: [] }), { type: 'event_msg', payload: { type: 'agent_message', message: 'twice' } }]) assert.deepEqual(entriesOf(line, 0), []);
  assert.deepEqual(bare(codex({ type: 'function_call', name: 'shell', call_id: 'a', arguments: '{"command":["ls","-l"],"path":"src"}' })),
    [{ kind: 'call', call: 'a', tool: 'shell', about: 'src', text: 'command: ["ls","-l"]\npath: src' }]);
  assert.deepEqual(bare(codex({ type: 'function_call', name: 'x', call_id: 'a', arguments: '{cut' })), [{ kind: 'call', call: 'a', tool: 'x', about: '{cut', text: '{cut' }]);
  assert.deepEqual(bare(codex({ type: 'custom_tool_call', name: 'exec', call_id: 'b', input: 'one\ntwo' })), [{ kind: 'call', call: 'b', tool: 'exec', about: 'one', text: 'one\ntwo' }]);
  for (const [output, failed] of [['Script completed\nWall time', false], ['Script failed\nWall time', true], ['Process exited with code 1', true], ['Process exited with code 0', false]] as const) {
    assert.deepEqual(bare(codex({ type: 'custom_tool_call_output', call_id: 'b', output: [{ type: 'input_text', text: output }] })), [{ kind: 'result', call: 'b', failed, text: output }]);
  }
});

test('a long text is cut and says so', () => {
  const [entry] = entriesOf(claude('assistant', [{ type: 'text', text: 'x'.repeat(5234) }]), 0);
  assert.equal(entry.text, `${'x'.repeat(4000)}\n… 1,234 more characters`);
});

test('follows a growing file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'transcript-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'one.jsonl');
  const line = (text: string) => JSON.stringify(claude('assistant', [{ type: 'text', text }])) + '\n';
  const follow = new Follow(2);
  await assert.rejects(follow.next(path));
  await writeFile(path, line('one') + line('two') + 'broken\n' + line('three'));
  const first = await follow.next(path);
  assert.deepEqual([first?.reset, first?.earlier, words(first)], [true, true, ['two', 'three']]);
  assert.equal(await follow.next(path), undefined);
  // Half a line waits for its end, also when it is cut inside a character.
  const next = Buffer.from(line('fünf'));
  const middle = next.indexOf('ü') + 1;
  await appendFile(path, next.subarray(0, middle));
  assert.equal(await follow.next(path), undefined);
  await appendFile(path, next.subarray(middle));
  assert.deepEqual(await follow.next(path).then(part => [part?.reset, words(part)]), [undefined, ['fünf']]);
  // The same line has the same key, however much is read.
  const all = await new Follow(9).next(path);
  assert.deepEqual([all?.earlier, words(all)], [undefined, ['one', 'two', 'three', 'fünf']]);
  assert.deepEqual(all?.entries.slice(1, 3).map(entry => entry.key), first?.entries.map(entry => entry.key));
  await writeFile(path, line('new'));
  assert.deepEqual(await follow.next(path).then(part => [part?.reset, words(part)]), [true, ['new']]);
  // After it could not be read, it starts again.
  await rm(path);
  await assert.rejects(follow.next(path));
  await writeFile(path, line('new'));
  assert.deepEqual(await follow.next(path).then(part => [part?.reset, words(part)]), [true, ['new']]);
});

test('reads further back until there are enough entries', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'transcript-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'one.jsonl');
  const line = (text: string) => JSON.stringify(claude('assistant', [{ type: 'text', text }])) + '\n';
  await writeFile(path, line('one') + line('two') + JSON.stringify({ type: 'system', data: 'x'.repeat(600_000) }) + '\n' + line('three'));
  assert.deepEqual(words(await new Follow(2).next(path)), ['two', 'three']);
  assert.deepEqual(words(await new Follow(1).next(path)), ['three']);
});

test('reads on beyond any size, over lines longer than a block', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'transcript-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'one.jsonl');
  const line = (text: string) => JSON.stringify(claude('assistant', [{ type: 'text', text }])) + '\n';
  const picture = JSON.stringify({ type: 'system', data: 'ü'.repeat(3_000_000) }) + '\n';
  await writeFile(path, [line('one'), picture, picture, line('two'), picture, picture, line('three'), 'half a li'].join(''));
  const follow = new Follow(9);
  const all = await follow.next(path);
  assert.deepEqual([words(all), all?.earlier], [['one', 'two', 'three'], undefined]);
  assert.deepEqual(await new Follow(2).next(path).then(part => [words(part), part?.earlier]), [['two', 'three'], true]);
  await appendFile(path, 'ne\n' + line('four'));
  assert.deepEqual(words(await follow.next(path)), ['four']);
});

test('the transcript stream', async t => {
  const asked: unknown[] = [];
  let parts: (TranscriptPart | Error)[] = [{ reset: true, entries: [{ key: '0', kind: 'agent', text: 'one' }] }];
  const said: unknown[][] = [];
  t.mock.method(console, 'error', (...line: unknown[]) => { said.push(line); });
  const app = await serve({ web: tmpdir(), port: 0, sample: true, repos: async () => sampleRepos, scanInterval: 60_000, followInterval: 5,
    transcripts: (host, id, count) => {
      asked.push([host, id, count]);
      if (id !== 'a') return;
      return async () => { const part = parts.shift(); if (part instanceof Error) throw part; return part; };
    } });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await app.close(); } };
  t.after(close);
  const url = `http://127.0.0.1:${app.port}/api/transcript`;
  const headers = { 'X-Dashboard-Token': app.token };
  assert.equal((await fetch(`${url}?host=claude&id=a&count=5`)).status, 403);
  for (const query of ['', '?host=other&id=a&count=5', '?host=claude&count=5', '?host=claude&id=a', '?host=claude&id=a&count=0', '?host=claude&id=a&count=2001', '?host=claude&id=a&count=x']) {
    assert.equal((await fetch(url + query, { headers })).status, 400, query);
  }
  assert.equal((await fetch(`${url}?host=claude&id=other&count=5`, { headers })).status, 404);
  const response = await fetch(`${url}?host=claude&id=a&count=5`, { headers });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.deepEqual(asked.at(-1), ['claude', 'a', 5]);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let read = '';
  const until = async (word: string) => { while (!read.includes(word)) read += (await reader.read()).value ?? assert.fail(`no ${word}`); };
  await until('"one"');
  assert.equal(app.followers, 1);
  // An error names no file, and is said once.
  parts = [new Error('ENOENT C:/private.jsonl'), new Error('ENOENT C:/private.jsonl'), { entries: [{ key: '1', kind: 'agent', text: 'two' }] }];
  await until('"two"');
  assert.equal(read.match(/"problem"/g)?.length, 1);
  assert.doesNotMatch(read, /private/);
  assert.deepEqual(said, []);
  await reader.cancel();
  for (let tries = 0; tries < 50 && app.followers; tries++) await setTimeout(10);
  assert.equal(app.followers, 0);
  // An open one does not hold up the end.
  const last = await fetch(`${url}?host=claude&id=a&count=5`, { headers });
  await close();
  await last.text();
});

test('a sample transcript grows while its agent works', async t => {
  assert.equal(sampleTranscripts('claude', 'none', 5), undefined);
  assert.equal(sampleTranscripts('claude', 'sample-2', 5), undefined);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const next = sampleTranscripts('claude', 'sample-4', 5)!;
  assert.deepEqual(await next().then(part => [part?.reset, part?.entries.length, part?.earlier]), [true, 5, true]);
  assert.equal(await next(), undefined);
  t.mock.timers.tick(4000);
  assert.deepEqual((await next())?.entries.map(entry => entry.kind), ['agent', 'call']);
  t.mock.timers.tick(4000);
  assert.deepEqual((await next())?.entries.map(entry => entry.kind), ['result']);
});
