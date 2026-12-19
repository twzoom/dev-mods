import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaults, loadSettings, saveSettings } from '../server/settings.ts';
import { discover, parseRepo } from '../server/repos.ts';
import { sampleRepos } from '../server/sample.ts';
import { serve } from '../server/http.ts';
import { acquire } from '../server/lock.ts';
import { build } from '../server/build.ts';
import { request } from 'node:http';

async function fixture(t: { after: (callback: () => Promise<void>) => void }) {
  const path = await mkdtemp(join(tmpdir(), 'dashboard-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('settings preserve unknown keys and reject invalid input', async t => {
  const root = await fixture(t);
  const directory = join(root, 'data');
  const checkout = join(root, 'dev-mods');
  const settings = await loadSettings(directory, checkout);
  assert.deepEqual(settings, defaults(checkout));
  await saveSettings(directory, { ...settings, future: 42 }, checkout);
  assert.equal((await loadSettings(directory, checkout)).future, 42);
  const invalid = '{"ignore":false}';
  await writeFile(join(directory, 'settings.json'), invalid, 'utf8');
  await assert.rejects(loadSettings(directory, checkout), /ignore/);
  assert.equal(await readFile(join(directory, 'settings.json'), 'utf8'), invalid);
});

test('discovery reads sibling origins, filtering ignored and unrelated repositories', async t => {
  const root = await fixture(t);
  const settings = { ...defaults(join(root, 'dev-mods')), ignore: ['ignored'], enterpriseHosts: ['git.example.org'] };
  for (const [name, url] of [
    ['dev-mods', 'git@github.com:example/dev-mods.git'],
    ['other', 'https://git.example.org/example/other.git'],
    ['ignored', 'https://github.com/example/ignored.git'],
    ['unrelated', 'https://gitlab.com/example/unrelated.git'],
  ]) {
    const git = join(root, name, '.git');
    await mkdir(git, { recursive: true });
    await writeFile(join(git, 'config'), `[remote "origin"]\n  url = ${url}\n`, 'utf8');
  }
  const repos = await discover(settings);
  assert.deepEqual(repos.map(repo => repo.folder), ['dev-mods', 'other']);
  assert.deepEqual(parseRepo('repo', 'https://user:secret@github.com/example/repo.git', []),
    { folder: 'repo', host: 'github.com', owner: 'example', name: 'repo' });
});

test('HTTP requires Host and token, and streams state', async t => {
  const web = await fixture(t);
  await writeFile(join(web, 'index.html'), 'sample', 'utf8');
  const app = await serve({ web, port: 0, sample: true, repos: async () => sampleRepos });
  t.after(app.close);
  const url = `http://127.0.0.1:${app.port}`;
  const headers = { 'X-Dashboard-Token': app.token };
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(url, { headers: { Host: 'example.org' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
  assert.equal((await fetch(url + '/api/state')).status, 403);
  assert.equal((await fetch(url + '/api/state', { method: 'POST' })).status, 403);
  assert.equal((await fetch(url + '/api/state?token=' + app.token, { method: 'POST' })).status, 403);
  const response = await fetch(url + '/api/state', { headers });
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await response.json(), { sample: true, repos: sampleRepos });
  const stream = await fetch(url + '/api/events', { headers });
  const reader = stream.body!.getReader();
  const { value } = await reader.read();
  assert.match(new TextDecoder().decode(value), /data: /);
  await reader.cancel();
});

test('one lock is published to concurrent launchers and dead owners are replaced', async t => {
  const directory = await fixture(t);
  const lock = await acquire(directory);
  assert.equal(lock.existing, undefined);
  const contender = acquire(directory);
  await lock.publish!(4180, 'test-token');
  assert.deepEqual((await contender).existing, { pid: process.pid, port: 4180, token: 'test-token' });
  await lock.release!();
  await writeFile(join(directory, 'dashboard.lock'), JSON.stringify({ pid: 2147483647 }), 'utf8');
  const replacement = await acquire(directory);
  assert.equal(replacement.existing, undefined);
  await replacement.release!();
});

test('build cache detects changes, deletions, missing output and failures', async t => {
  const root = await fixture(t);
  const web = join(root, 'web');
  const data = join(root, 'data');
  await mkdir(join(web, 'dist'), { recursive: true });
  await writeFile(join(web, 'dist', 'index.html'), '', 'utf8');
  const source = join(web, 'index.html');
  await writeFile(source, 'first', 'utf8');
  const calls: string[][] = [];
  const run = (_web: string, args: string[]) => { calls.push(args); };
  await build(web, data, run);
  await build(web, data, run);
  assert.equal(calls.length, 2);
  await writeFile(source, 'second', 'utf8');
  await assert.rejects(build(web, data, () => { throw Error('build failed'); }), /build failed/);
  await build(web, data, run);
  assert.equal(calls.length, 4);
  await rm(source);
  await build(web, data, run);
  assert.equal(calls.length, 6);
  await rm(join(web, 'dist', 'index.html'));
  await build(web, data, run);
  assert.equal(calls.length, 8);
});

