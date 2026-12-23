import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CacheClock, cacheStep, contextSize } from '../server/cache.ts';
import { inboxItems } from '../server/inbox.ts';
import { merge, parseLine, type Place } from '../server/sessions.ts';
import { cacheSettings, validate } from '../server/settings.ts';

const minute = 60_000;
const ended = Date.UTC(2030, 0, 1);
const root = join(import.meta.dirname, 'atlas');
const place: Place = { repo: { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' }, path: root, worktrees: [] };

/** The merged session whose newest hook line is `event`. */
function session(event: string, time = ended, host: 'claude' | 'codex' = 'claude') {
  const hook = parseLine(JSON.stringify({ v: 1, event, session: 'one', cwd: root, time }), host, 'one')!;
  const agents = { readAt: time + 1, since: new Map([['one', time]]),
    rows: [{ id: 'one', cwd: root, status: event === 'working' ? 'busy' : 'idle', startedAt: 0, short: 'abcdef12' }] };
  return merge([hook], host === 'claude' ? agents : undefined, [place], time + 1);
}

async function items(rows: ReturnType<typeof session>, at: number, settings = cacheSettings({}), path?: string) {
  await new CacheClock(() => at).mark(rows, settings, () => path);
  return inboxItems({ repos: [], sessions: rows }).filter(item => item.kind === 'agent-cache');
}

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const usage = (input: number, more: object = {}) => JSON.stringify({ type: 'assistant', ...more,
  message: { usage: { input_tokens: input, cache_creation_input_tokens: 2000, cache_read_input_tokens: 100_000, output_tokens: 500 } } }) + '\n';

test('a waiting agent is warned before the expiry, told after it and cleared by its next turn', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cache-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'transcript.jsonl');
  await writeFile(path, usage(1500) + usage(900_000, { isSidechain: true }));

  for (const event of ['finished', 'waiting']) {
    assert.deepEqual(await items(session(event), ended + 50 * minute - 1), []);
    const [warning] = await items(session(event), ended + 50 * minute, undefined, path);
    assert.equal(warning.title, `Claude's cache expires at ${time(ended + 60 * minute)}`);
    assert.equal(warning.since, ended + 50 * minute);
    assert.deepEqual(warning.action, { type: 'agents' });
    const [expired] = await items(session(event), ended + 60 * minute, undefined, path);
    assert.equal(expired.title, "Claude's cache has expired · 104k tokens of context");
    assert.equal(expired.id, warning.id);
  }
  // A new turn and a stop both clear it.
  for (const event of ['working', 'ended', 'started']) assert.deepEqual(await items(session(event), ended + 90 * minute), []);
  const [again] = await items(session('finished', ended + 90 * minute), ended + 141 * minute);
  assert.match(again.title, /expires at/);
});

test('lifetime and lead come from the settings, and Codex is off without its own', async () => {
  const settings = cacheSettings({ cache: { claudeMinutes: 5, warnMinutes: 1 } });
  assert.deepEqual(await items(session('finished'), ended + 4 * minute - 1, settings), []);
  assert.equal((await items(session('finished'), ended + 4 * minute, settings)).length, 1);
  assert.deepEqual(await items(session('finished', ended, 'codex'), ended + 90 * minute), []);
  const codex = await items(session('finished', ended, 'codex'), ended + 90 * minute, cacheSettings({ cache: { codexMinutes: 30 } }));
  assert.equal(codex[0].title, "Codex's cache has expired");
});

test('done agents and sessions without hook lines get no warning', async () => {
  const [done] = session('finished');
  done.group = 'completed';
  assert.deepEqual(await items([done], ended + 90 * minute), []);
  // Its process ended after the turn, and a message would go on in it: its row says so, but it does not ask for the owner.
  const [rested] = session('finished');
  Object.assign(rested, { group: 'completed', state: 'ended', replies: true });
  assert.deepEqual(await items([rested], ended + 90 * minute), []);
  assert.equal(rested.cache?.expired, true);
  const listed = merge([], { readAt: ended, since: new Map([['two', ended]]),
    rows: [{ id: 'two', cwd: root, status: 'idle', startedAt: ended }] }, [place], ended);
  assert.deepEqual(await items(listed, ended + 90 * minute), []);
});

test('the context size is the last usage entry, however far back, and unknown without one', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cache-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'transcript.jsonl');
  assert.equal(await contextSize(path), undefined);
  await writeFile(path, 'not json\n');
  assert.equal(await contextSize(path), undefined);
  await appendFile(path, usage(1) + usage(1500) + JSON.stringify({ type: 'user', text: 'x'.repeat(600_000) }) + '\n');
  assert.equal(await contextSize(path), 104_000);
});

test('cache settings are checked', () => {
  const checkout = import.meta.dirname;
  for (const [cache, key] of [[1, 'cache'], [{ claudeMinutes: 0 }, 'cache.claudeMinutes'], [{ warnMinutes: -1 }, 'cache.warnMinutes'],
    [{ codexMinutes: '5' }, 'cache.codexMinutes']] as const) {
    assert.throws(() => validate({ cache }, checkout), new RegExp(`Invalid settings.json key: ${key.replace('.', '\\.')}$`));
  }
  assert.deepEqual(cacheSettings(validate({ cache: { warnMinutes: 0 } }, checkout)), { claudeMinutes: 60, codexMinutes: undefined, warnMinutes: 0 });
});

test('the scan step keeps the last good settings when they cannot be read', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cache-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'transcript.jsonl');
  await writeFile(path, usage(1500));
  let broken = true;
  const load = async () => {
    if (broken) throw Error('Invalid settings.json key: ci.attempts');
    return cacheSettings({ cache: { claudeMinutes: 5 } });
  };
  const step = cacheStep(load, cacheSettings({}), () => path, new CacheClock(() => ended + 6 * minute));
  assert.equal((await step(session('finished')))[0].cache, undefined);
  broken = false;
  assert.equal((await step(session('finished')))[0].cache?.context, 104_000);
  broken = true;
  assert.equal((await step(session('finished')))[0].cache?.expired, true);
});
