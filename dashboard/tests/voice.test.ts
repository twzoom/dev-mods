import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { serve } from '../server/http.ts';
import { launch } from '../server/start.ts';
import { defaults, validate, type Settings } from '../server/settings.ts';
import { readRecording, Voice, wordsOf } from '../server/voice.ts';
import { HEADER, MAX_BYTES, RATE } from '../voice.ts';

/** Removed after every test has closed what uses them. */
const folders: string[] = [];
after(async () => {
  for (const path of folders) await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function wav(samples = RATE, { rate = RATE, channels = 1 } = {}) {
  const file = Buffer.alloc(HEADER + samples * 2);
  file.write('RIFF', 0, 'latin1');
  file.writeUInt32LE(file.length - 8, 4);
  file.write('WAVEfmt ', 8, 'latin1');
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(channels, 22);
  file.writeUInt32LE(rate, 24);
  file.writeUInt32LE(rate * 2, 28);
  file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34);
  file.write('data', 36, 'latin1');
  file.writeUInt32LE(samples * 2, 40);
  return file;
}

async function* body(...chunks: Buffer[]) { yield* chunks; }
const still = new AbortController().signal;

/** A whisper-cli that runs `script`. It finds its arguments in `args` and what it was given in `sound`. */
async function fixture(script: string) {
  const root = await mkdtemp(join(tmpdir(), 'voice-'));
  folders.push(root);
  const bin = join(root, 'bin');
  const directory = join(root, 'data');
  await mkdir(bin);
  await writeFile(join(bin, 'fake.mjs'), `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const sound = readFileSync(args[args.indexOf('-f') + 1]);
writeFileSync(${JSON.stringify(join(root, 'call.json'))}, JSON.stringify({ args, bytes: sound.length }));
${script}`);
  const windows = process.platform === 'win32';
  const whisper = join(bin, windows ? 'whisper-cli.cmd' : 'whisper-cli');
  await writeFile(whisper, windows ? `@"${process.execPath}" "%~dp0fake.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${bin}/fake.mjs" "$@"\n`);
  if (!windows) await chmod(whisper, 0o755);
  const model = join(root, 'ggml-base.en.bin');
  await writeFile(model, 'model');
  const system = { platform: process.platform, env: { PATH: bin }, exists: (path: string) => path === whisper, realpath: (path: string) => path };
  return { root, directory, whisper, model, system, left: () => readdir(join(directory, 'voice')).catch(() => []),
    call: async () => JSON.parse(await readFile(join(root, 'call.json'), 'utf8')) as { args: string[]; bytes: number } };
}

async function started(call: () => Promise<unknown>) {
  for (let tries = 0; tries < 200; tries++) {
    if (await call().then(() => true, () => false)) return;
    await setTimeout(50);
  }
  assert.fail('whisper-cli did not start');
}

test('a recording becomes text and leaves no file', async t => {
  const { directory, model, system, left, call } = await fixture(`console.log('\\n Grüße from  the');console.log(' garden. [BLANK_AUDIO]');`);
  const voice = new Voice(directory, async () => ({ model }), { system });
  assert.deepEqual(await voice.transcribe(body(wav()), still), { text: 'Grüße from the garden.' });
  const { args, bytes } = await call();
  assert.equal(bytes, wav().length);
  assert.deepEqual([args[1], args.slice(4)], [model, ['-l', 'auto', '-nt', '-np']]);
  assert.deepEqual(await left(), []);
});

test('a failure and a cancel are told and leave no file', async t => {
  const failing = await fixture(`console.error('whisper_init: loading\\nerror: bad model');process.exit(3);`);
  const broken = new Voice(failing.directory, async () => ({ model: failing.model }), { system: failing.system });
  await assert.rejects(broken.transcribe(body(wav()), still), { message: 'whisper-cli failed: error: bad model' });
  assert.deepEqual(await failing.left(), []);

  // It ends on its own soon, as stopping a .cmd leaves what it started.
  const slow = await fixture(`const end = Date.now() + 1500;
const wait = setInterval(() => { if (Date.now() > end) clearInterval(wait); }, 20);`);
  const voice = new Voice(slow.directory, async () => ({ model: slow.model }), { system: slow.system });
  const page = new AbortController();
  const first = assert.rejects(voice.transcribe(body(wav()), page.signal), { message: 'Stopped' });
  await started(slow.call);
  await assert.rejects(voice.transcribe(body(wav()), still), /Another recording/);
  page.abort();
  await first;
  assert.deepEqual(await slow.left(), []);
  assert.deepEqual(await voice.transcribe(body(wav()), still), { text: '' });
  const impatient = new Voice(slow.directory, async () => ({ model: slow.model }), { system: slow.system, timeout: 1 });
  await assert.rejects(impatient.transcribe(body(wav()), still), /took too long/);
  assert.deepEqual(await slow.left(), []);
});

test('only the page\'s recordings are taken', async () => {
  assert.equal((await readRecording(body(wav().subarray(0, 20), wav().subarray(20)))).length, wav().length);
  for (const bad of [Buffer.from('ID3 an mp3'), wav(0), wav(9, { rate: 44_100 }), wav(9, { channels: 2 }), wav().subarray(0, 900),
    Buffer.concat([wav(), Buffer.from('more')])]) await assert.rejects(readRecording(body(bad)), /no recording/);
  const most = (MAX_BYTES - HEADER) / 2;
  assert.equal((await readRecording(body(wav(most)))).length, MAX_BYTES);
  await assert.rejects(readRecording(body(wav(most), Buffer.alloc(1))), /too long/);
});

test('the words are one line', () => {
  assert.equal(wordsOf('\n [BLANK_AUDIO]\n'), '');
  assert.equal(wordsOf(' One.\r\n Two [sic].\n'), 'One. Two [sic].');
});

test('the state says what is missing', async t => {
  const { root, directory, whisper, model, system } = await fixture('');
  const { platform } = system;
  const state = (settings: Settings['voice'], env = system.env) => new Voice(directory, async () => settings, { system: { ...system, env } }).state();
  const name = 'ggml-base.en.bin';
  assert.deepEqual(await state({ model }), { ready: true, platform, whisper: 'found', model: 'found', name });
  assert.deepEqual(await state({ model, whisper }, { PATH: '' }), { ready: true, platform, whisper: 'found', model: 'found', name });
  assert.deepEqual(await state(undefined, { PATH: '' }), { ready: false, platform, whisper: 'unset', model: 'unset' });
  assert.deepEqual(await state({ whisper: join(root, 'no'), model: root }),
    { ready: false, platform, whisper: 'missing', model: 'missing', name: root.split(/[\\/]/).pop() });
  const broken = new Voice(directory, async () => { throw new Error('Invalid settings.json key: voice'); }, { system });
  assert.deepEqual(await broken.state(), { ready: false, platform, whisper: 'unset', model: 'unset', error: 'Invalid settings.json key: voice' });
  await assert.rejects(new Voice(directory, async () => undefined, { system }).transcribe(body(wav()), still), /not set up/);
});

test('what a crash left is removed at the start', async t => {
  const { directory, model, system, left } = await fixture('');
  await mkdir(join(directory, 'voice'), { recursive: true });
  await writeFile(join(directory, 'voice', 'old.wav'), 'x');
  await writeFile(join(directory, 'settings.json'), '{}');
  await new Voice(directory, async () => ({ model }), { system }).transcribe(body(wav()), still);
  assert.deepEqual([await left(), (await stat(join(directory, 'settings.json'))).isFile()], [[], true]);
});

test('voice settings are absolute paths', () => {
  const checkout = process.cwd();
  const check = (voice: unknown) => () => validate({ ...defaults(checkout), voice }, checkout);
  assert.deepEqual(check({ model: checkout, later: 1 })().voice, { model: checkout, later: 1 });
  for (const [bad, key] of [['x', 'voice'], [{ model: 'base.bin' }, 'voice.model'], [{ whisper: 1 }, 'voice.whisper']] as const) {
    assert.throws(check(bad), { message: `Invalid settings.json key: ${key}` });
  }
});

test('the route needs the token, a recording and a small one', async t => {
  const { root, directory, model, system, left, call } = await fixture(`console.error('secret words');process.exit(1);`);
  const said: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { said.push(args.join(' ')); });
  const voice = new Voice(directory, async () => ({ model }), { system });
  const app = await serve({ web: root, port: 0, sample: true, repos: async () => [], voice, snapshot: async () => ({ repos: [], voice: await voice.state() }) });
  t.after(app.close);
  const post = async (sound: Buffer, { token = app.token, type = 'audio/wav' } = {}) => {
    const response = await fetch(`http://127.0.0.1:${app.port}/api/transcribe`, { method: 'POST', body: new Uint8Array(sound),
      headers: { 'X-Dashboard-Token': token, 'Content-Type': type } });
    const text = await response.text();
    return [response.status, text && JSON.parse(text).message];
  };
  assert.deepEqual(await post(wav(), { token: '' }), [403, '']);
  assert.deepEqual(await post(wav(), { type: 'text/plain' }), [400, '']);
  assert.deepEqual(await post(Buffer.from('x')), [400, 'That is no recording']);
  assert.deepEqual(await post(wav(MAX_BYTES / 2)), [413, 'The recording is too long']);
  await assert.rejects(call());
  assert.deepEqual(await post(wav()), [502, 'whisper-cli failed: secret words']);
  assert.deepEqual([await left(), said], [[], ['Dashboard voice: a recording was not written down: whisper-cli failed']]);
  const state = await (await fetch(`http://127.0.0.1:${app.port}/api/state`, { headers: { 'X-Dashboard-Token': app.token } })).json();
  assert.equal(state.voice.ready, true);
});

test('a page that goes away stops whisper-cli', async t => {
  const { root, directory, model, system, left, call } = await fixture(`const end = Date.now() + 1500;
const wait = setInterval(() => { if (Date.now() > end) clearInterval(wait); }, 20);`);
  const voice = new Voice(directory, async () => ({ model }), { system });
  const app = await serve({ web: root, port: 0, sample: true, repos: async () => [], voice });
  t.after(app.close);
  const page = new AbortController();
  const sent = fetch(`http://127.0.0.1:${app.port}/api/transcribe`, { method: 'POST', body: new Uint8Array(wav()), signal: page.signal,
    headers: { 'X-Dashboard-Token': app.token, 'Content-Type': 'audio/wav' } });
  await started(call);
  page.abort();
  await assert.rejects(sent);
  for (let tries = 0; (await left()).length && tries < 200; tries++) await setTimeout(50);
  assert.deepEqual(await left(), []);
});

test('sample mode checks a recording and runs nothing', async t => {
  const { directory } = await fixture('');
  const app = await launch(['--sample', '--port', '45182'], { directory, checkout: fileURLToPath(new URL('../../', import.meta.url)),
    build: async () => {}, browser: () => {}, tools: () => { throw Error('No tools in sample mode'); } });
  t.after(() => app!.close());
  const response = await fetch(`http://127.0.0.1:${app!.port}/api/transcribe`, { method: 'POST', body: new Uint8Array(wav(RATE * 2)),
    headers: { 'X-Dashboard-Token': app!.token, 'Content-Type': 'audio/wav' } });
  assert.deepEqual(await response.json(), { text: 'Sample data: 2.0 s of sound, not written down.' });
  assert.equal(await stat(join(directory, 'voice')).catch(() => 'none'), 'none');
});
