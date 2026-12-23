import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Messages } from '../server/messages.ts';

const claude = (type: string, content: unknown, more = {}) => JSON.stringify({ type, message: { role: type, content }, ...more }) + '\n';
const codex = (role: string, text: string) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role,
  content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] } }) + '\n';

test('the last message of a turn comes from either transcript', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'messages-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const one = join(directory, 'claude.jsonl'), two = join(directory, 'codex.jsonl');
  const messages = new Messages();
  const read = async (path: string) => (await messages.read([path, join(directory, 'missing')])).get(path);
  await writeFile(one, claude('user', 'Work') + claude('assistant', [{ type: 'text', text: 'Shall I é?' }])
    + claude('assistant', [{ type: 'tool_use', name: 'Bash', input: {} }]) + claude('user', [{ type: 'tool_result', content: 'ok' }])
    + claude('assistant', [{ type: 'text', text: 'a subagent' }], { isSidechain: true }) + '{"cut');
  assert.equal(await read(one), 'Shall I é?');
  await appendFile(one, '\n' + claude('user', [{ type: 'text', text: 'Yes' }]));
  assert.equal(await read(one), undefined);
  await appendFile(one, claude('assistant', [{ type: 'text', text: 'x'.repeat(9000) + 'end' }]));
  const long = await read(one);
  assert.equal(long?.length, 8001);
  assert.ok(long?.startsWith('…x') && long.endsWith('end'));
  await writeFile(two, codex('user', 'Work') + codex('assistant', 'Done?') + JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } }) + '\n');
  assert.equal(await read(two), 'Done?');
});
