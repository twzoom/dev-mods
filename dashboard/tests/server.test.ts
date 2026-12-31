import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ciSettings, conflictSettings, defaults, loadSettings, savePlanet, saveSettings } from '../server/settings.ts';
import { wordless } from '../server/names.ts';
import { discover, parseRepo } from '../server/repos.ts';
import { sampleRepos, sampleSnapshot, sampleActions, sampleAgents, sampleSetup, sampleTools, sampleUpdate } from '../server/sample.ts';
import { Dismissed, hiddenItem, requestItem } from '../server/dismissed.ts';
import { inboxItems } from '../server/inbox.ts';
import { loadBaseline } from '../server/setup.ts';
import { fileURLToPath } from 'node:url';
import { serve, type State } from '../server/http.ts';
import { Refused } from '../server/git.ts';
import { Outdated } from '../server/mockups.ts';
import { Shares } from '../server/shares.ts';
import { acquire, identify } from '../server/lock.ts';
import { build } from '../server/build.ts';
import { request } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { interrupter, launch } from '../server/start.ts';
import type { Handoff } from '../server/supervisor.ts';
import { Updates } from '../server/updates.ts';
import { liveSystem } from '../server/agents.ts';

const folders: string[] = [];

/** A temporary folder, removed after the last test. */
async function fixture() {
  const path = await mkdtemp(join(tmpdir(), 'dashboard-'));
  folders.push(path);
  return path;
}

// Not in a hook of the test: those run in the order they were added, so the folder would go while the test's dashboard
// still writes there. When that fails, Node skips the hook that closes the dashboard, and the run never ends.
after(async () => {
  // Windows can briefly hold the directory after the last filesystem watcher closes.
  for (const path of folders) await rm(path, { recursive: true, force: true, maxRetries: 3 });
});

/** Read the event stream until a state matches. */
async function until(reader: ReadableStreamDefaultReader<Uint8Array>, matches: (state: State) => boolean) {
  const decoder = new TextDecoder();
  let pending = '';
  for (;;) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    pending += decoder.decode(value, { stream: true });
    let end: number;
    while ((end = pending.indexOf('\n\n')) >= 0) {
      const state = JSON.parse(pending.slice(6, end)) as State;
      pending = pending.slice(end + 2);
      if (matches(state)) return state;
    }
  }
}

test('settings preserve unknown keys and reject invalid input', async () => {
  const root = await fixture();
  const directory = join(root, 'data');
  const checkout = join(root, 'dev-mods');
  const settings = await loadSettings(directory, checkout);
  assert.deepEqual(settings, {
    root, ignore: [], enterpriseHosts: [], agents: {}, updates: {}, planets: {}, homeView: 'list',
  });
  await saveSettings(directory, { ...settings, future: 42 }, checkout);
  assert.equal((await loadSettings(directory, checkout)).future, 42);
  await assert.rejects(saveSettings(directory, { ...settings, root: 'relative' }, checkout), /root/);
  assert.equal((await loadSettings(directory, checkout)).future, 42);
  const invalid = '{"ignore":false}';
  await writeFile(join(directory, 'settings.json'), invalid, 'utf8');
  await assert.rejects(loadSettings(directory, checkout), /ignore/);
  assert.equal(await readFile(join(directory, 'settings.json'), 'utf8'), invalid);
});

test('settings validate the batch cap', async () => {
  const path = await fixture();
  const save = (batch: unknown) => saveSettings(path, { ...defaults(join(path, 'checkout')), batch } as never, path);
  for (const bad of [null, 3, { atOnce: 0 }, { atOnce: 101 }, { atOnce: 1.5 }, { atOnce: '2' }]) await assert.rejects(save(bad), /batch/);
  await save({});
  await save({ atOnce: 2 });
  assert.equal((await loadSettings(path, path)).batch?.atOnce, 2);
});

test('settings validate machine start thresholds and keep future keys', async () => {
  const path = await fixture();
  const save = (limits: unknown) => saveSettings(path, { ...defaults(path), limits } as never, path);
  for (const bad of [null, [], 0, { fiveHourStartBelow: -1 }, { weeklyStartBelow: 101 }, { fiveHourStartBelow: '80' },
    { weeklyStartBelow: null }, { weeklyStartBelow: NaN }]) await assert.rejects(save(bad), /limits/);
  for (const limits of [{}, { fiveHourStartBelow: 87.5, future: true }, { fiveHourStartBelow: 0, weeklyStartBelow: 100 }]) {
    await save(limits);
    assert.deepEqual((await loadSettings(path, path)).limits, limits);
  }
});

test('settings validate remote mode', async () => {
  const path = await fixture();
  const save = (remote: unknown) => saveSettings(path, { ...defaults(path), remote } as never, path);
  assert.equal((await loadSettings(path, path)).remote, undefined);
  for (const bad of [null, true, 'on', 'funnel', {}]) await assert.rejects(save(bad), /remote/);
  await save('tailscale');
  assert.equal((await loadSettings(path, path)).remote, 'tailscale');
});

test('discovery reads sibling origins, filtering ignored and unrelated repositories', async () => {
  const root = await fixture();
  const settings = { ...defaults(join(root, 'dev-mods')), ignore: ['ignored'], enterpriseHosts: ['GIT.EXAMPLE.ORG'] };
  for (const [name, url] of [
    ['dev-mods', 'git@github.com:example/dev-mods.git'],
    ['other', 'https://git.example.org/example/other.git'],
    ['ignored', 'https://github.com/example/ignored.git'],
    ['unrelated', 'https://gitlab.com/example/unrelated.git'],
    ['ssh', 'ssh://git@tenant.ghe.com/example/repo.git'],
    ['lookalike', 'https://tenant.ghe.com.example.org/example/repo.git'],
  ]) {
    const git = join(root, name, '.git');
    await mkdir(git, { recursive: true });
    await writeFile(join(git, 'config'), `[remote "origin"]\n  url = ${url}\n`, 'utf8');
  }
  const linked = join(root, '日本語');
  const gitdir = join(root, 'linked-metadata');
  await mkdir(linked);
  await mkdir(gitdir);
  await writeFile(join(linked, '.git'), 'gitdir: ../linked-metadata\n', 'utf8');
  await writeFile(join(gitdir, 'commondir'), '../dev-mods/.git\n', 'utf8');
  await mkdir(join(root, 'missing'));
  await mkdir(join(root, 'broken'));
  await writeFile(join(root, 'broken', '.git'), 'not a gitdir', 'utf8');
  const repos = await discover(settings);
  assert.deepEqual(new Set(repos.map(repo => repo.folder)), new Set(['dev-mods', 'other', 'ssh', '日本語']));
  assert.deepEqual(parseRepo('repo', 'https://user:secret@github.com/example/repo.git', []),
    { folder: 'repo', host: 'github.com', owner: 'example', name: 'repo' });
});

test('HTTP requires Host and token, and streams state', async t => {
  const web = await fixture();
  await writeFile(join(web, 'index.html'), 'sample', 'utf8');
  let repos = sampleRepos;
  const app = await serve({ web, port: 0, sample: true, repos: async () => repos, scanInterval: 30 });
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
  const wrongPort = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(url, { headers: { Host: '127.0.0.1:1' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(wrongPort, 403);
  assert.equal((await fetch(url + '/api/state')).status, 403);
  assert.equal((await fetch(url + '/api/state', { method: 'POST' })).status, 403);
  assert.equal((await fetch(url + '/api/state?token=' + app.token, { method: 'POST' })).status, 403);
  assert.equal((await fetch(url + '/api/state', { method: 'POST', headers: { 'X-Dashboard-Token': 'wrong' } })).status, 403);
  assert.equal((await fetch(url + '/api/state', { method: 'POST', headers })).status, 404);
  assert.equal((await fetch(url + '/%2e%2e%2fsecret')).status, 403);
  const response = await fetch(url + '/api/state', { headers });
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const { updated, ...first } = await response.json();
  assert.equal(typeof updated, 'number');
  assert.deepEqual(first, { sample: true, repos: sampleRepos, inbox: [], error: '', homeView: 'list', planets: {} });
  const stream = await fetch(url + '/api/events', { headers });
  const reader = stream.body!.getReader();
  const { value } = await reader.read();
  assert.match(new TextDecoder().decode(value), /data: /);
  assert.equal(app.subscribers, 1);
  repos = sampleRepos.slice(1);
  assert.deepEqual((await until(reader, state => state.repos.length === repos.length)).repos, repos);
  await reader.cancel();
  for (let i = 0; i < 20 && app.subscribers; i++) await setTimeout(10);
  assert.equal(app.subscribers, 0);
  const next = await serve({ web, port: app.port, sample: true, repos: async () => repos });
  t.after(next.close);
  assert.ok(next.port > app.port);
  assert.notEqual(next.token, app.token);
});

test('one lock is published to concurrent launchers and dead owners are replaced', async t => {
  const directory = await fixture();
  const lock = await acquire(directory);
  assert.equal(lock.existing, undefined);
  const app = await serve({ web: directory, port: 0, sample: true, repos: async () => sampleRepos });
  t.after(app.close);
  const contender = acquire(directory);
  await lock.publish!(app.port, app.token);
  const existing = (await contender).existing!;
  assert.equal(existing.pid, process.pid);
  assert.equal(existing.port, app.port);
  assert.equal(existing.token, app.token);
  const file = join(directory, 'dashboard.lock');
  if (process.platform === 'win32') {
    // Resolve the access rules to SIDs. SDDL may use an account alias
    // (for example, for the local administrator on a hosted CI runner).
    const command = [
      '$ErrorActionPreference = "Stop"',
      '$acl = [IO.File]::GetAccessControl($env:DASHBOARD_TEST_LOCK)',
      '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
      '$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))',
      'if (-not $acl.AreAccessRulesProtected -or $rules.Count -ne 1) { throw "Expected one protected access rule" }',
      'if ($rules[0].IsInherited -or $rules[0].IdentityReference.Value -ne $sid) { throw "Expected the owner account only" }',
      'if ($rules[0].AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl) { throw "Expected owner full control" }',
    ].join('; ');
    const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], {
      env: { ...process.env, DASHBOARD_TEST_LOCK: file }, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
  } else {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
  await lock.publish!(app.port, 'wrong-token');
  await assert.rejects(acquire(directory), /did not confirm its identity/);
  await lock.release!();
  for (const stale of [
    { pid: 2147483647 },
    { pid: process.pid, started: 'old process' },
    { pid: process.pid, started: 'old process', port: app.port, token: 'old token' },
  ]) {
    await writeFile(file, JSON.stringify(stale), 'utf8');
    const replacement = await acquire(directory);
    assert.equal(replacement.existing, undefined);
    await replacement.release!();
  }
});

test('the lock is published while another program reads it', async () => {
  const directory = join(await fixture(), 'data');
  const lock = await acquire(directory);
  // Windows refuses to replace a file that is open.
  const reader = await open(join(directory, 'dashboard.lock'));
  const published = lock.publish!(4180, 'token');
  await setTimeout(1200);
  await reader.close();
  await published;
  assert.equal(JSON.parse(await readFile(join(directory, 'dashboard.lock'), 'utf8')).port, 4180);
  await lock.release!();
});

test('launcher reuses before building and previews leave live state alone', async () => {
  const checkout = await fixture();
  const directory = join(checkout, 'data');
  let builds = 0;
  const opened: number[] = [];
  const options = {
    checkout, directory,
    build: async () => { builds++; },
    browser: (port: number) => { opened.push(port); },
  };
  const first = await launch(['--sample'], options);
  assert.ok(first);
  assert.equal(await launch([], options), undefined);
  assert.deepEqual(opened, [first.port, first.port]);
  assert.equal(builds, 1);
  const before = await readFile(join(directory, 'dashboard.lock'), 'utf8');
  const preview = await launch(['--sample', '--port', String(first.port + 1)], options);
  assert.ok(preview);
  const state = await (await fetch(`http://127.0.0.1:${preview.port}/api/state`,
    { headers: { 'X-Dashboard-Token': preview.token } })).json() as State;
  assert.deepEqual([...new Set(state.sessions?.map(session => session.group))],
    ['needs-input', 'review', 'working', 'completed']);
  assert.deepEqual(state.usage?.limits.map(tool => tool.state), ['ok', 'ok', 'missing']);
  const held = state.repos.find(repo => repo.batch)?.batch?.issues.find(issue => issue.hold);
  assert.ok(held?.hold);
  assert.equal(held.hold.resetsAt, state.usage?.limits.find(tool => tool.id === 'claude')?.windows[0].resetsAt);
  assert.equal(await readFile(join(directory, 'dashboard.lock'), 'utf8'), before);
  const picked = await fetch(`http://127.0.0.1:${preview.port}/api/planet`, {
    method: 'POST', body: '{"folder":"atlas","style":"sun"}',
    headers: { 'X-Dashboard-Token': preview.token, 'Content-Type': 'application/json' },
  });
  assert.equal(picked.status, 204);
  const { planets } = await (await fetch(`http://127.0.0.1:${preview.port}/api/state`,
    { headers: { 'X-Dashboard-Token': preview.token } })).json() as State;
  assert.equal(planets.atlas.style, 'sun');
  assert.notEqual(planets.garden.style, 'sun');
  await assert.rejects(stat(join(directory, 'settings.json')), { code: 'ENOENT' });
  assert.equal(opened.length, 2);
  await preview.close();
  await first.close();
});

test('--tailscale turns remote mode on, also in a dashboard that runs, and stopping takes the route down', async t => {
  const checkout = await fixture();
  const directory = join(checkout, 'data');
  const log: string[] = [];
  let end = () => {};
  const options = { checkout, directory, build: async () => {}, browser: () => { log.push('browser'); }, say: (line: string) => { log.push(line); },
    tunnel: () => ({ name: async () => 'desk.tail1234.ts.net',
      open: async () => { log.push('route'); return { ended: new Promise<void>(done => { end = done; }) }; },
      close: async () => { end(); } }) };
  const on = 'Phone access is on at https://desk.tail1234.ts.net/. Pair a phone under Update.';
  for (const args of [['--sample', '--tailscale'], ['--sample', '--port', '4999', '--tailscale']]) await assert.rejects(launch(args, options), /--tailscale does not go with/);
  const app = await launch([], options);
  assert.ok(app);
  t.after(() => app.close().catch(() => {}));
  await setTimeout(50);
  assert.deepEqual(log.splice(0), ['browser']);
  assert.equal(await launch(['--tailscale'], options), undefined);
  assert.deepEqual(log.splice(0), ['route', on, on, 'browser'], 'both the running dashboard and this one say it');
  await app.close();

  const settings = await loadSettings(directory, checkout);
  await saveSettings(directory, { ...settings, remote: 'tailscale' }, checkout);
  const again = await launch([], options);
  assert.ok(again);
  t.after(() => again.close().catch(() => {}));
  for (let tries = 0; !log.includes(on) && tries < 100; tries++) await setTimeout(10);
  assert.ok(log.includes('route') && log.includes(on));
  await again.close();
  log.length = 0;

  const sample = await launch(['--sample'], options);
  assert.ok(sample);
  t.after(() => sample.close().catch(() => {}));
  await launch(['--tailscale'], options);
  assert.deepEqual(log, ['browser', 'The running dashboard shows sample data, so phone access stays off. Stop it first.', 'browser']);
  await sample.close();
});

test('a start ends the route of a crashed dashboard, with remote mode off too', async t => {
  const checkout = await fixture();
  const directory = join(checkout, 'data');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
  t.after(async () => { child.kill(); });
  const record = join(directory, 'remote', 'route.json');
  await mkdir(join(directory, 'remote'), { recursive: true });
  await writeFile(record, JSON.stringify({ v: 1, port: 1, pid: child.pid, started: await identify(child.pid!) }));
  const options = { checkout, directory, build: async () => {}, browser: () => {} };
  const preview = await launch(['--sample', '--port', '4297'], options);
  await preview!.close();
  assert.equal(child.exitCode ?? child.signalCode, null, 'a preview leaves it');
  const app = await launch([], options);
  assert.ok(app);
  t.after(() => app.close().catch(() => {}));
  for (let tries = 0; child.exitCode === null && child.signalCode === null && tries < 100; tries++) await setTimeout(20);
  assert.notEqual(child.exitCode ?? child.signalCode, null);
  await assert.rejects(stat(record), { code: 'ENOENT' });
  await app.close();
});

test('build cache detects changes, deletions, missing output and failures', async () => {
  const root = await fixture();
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
  const page = await build(web, data, run);
  assert.equal(calls.length, 8);
  // The page imports files that stand beside its folder.
  await writeFile(join(root, 'words.ts'), 'export {}', 'utf8');
  const next = await build(web, data, run);
  assert.equal(calls.length, 10);
  assert.notEqual(next, page);
  assert.equal(await build(web, data, run), next);
});

test('scan errors and refresh time are streamed', async t => {
  const web = await fixture();
  let failing = false;
  const app = await serve({
    web, port: 0, sample: true, scanInterval: 20,
    repos: async () => { if (failing) throw Error('root is gone'); return sampleRepos; },
  });
  t.after(app.close);
  const stream = await fetch(`http://127.0.0.1:${app.port}/api/events`, { headers: { 'X-Dashboard-Token': app.token } });
  const reader = stream.body!.getReader();
  const first = await until(reader, () => true);
  await until(reader, state => state.updated > first.updated);
  failing = true;
  const failed = await until(reader, state => state.error !== '');
  assert.equal(failed.error, 'root is gone');
  assert.deepEqual(failed.repos, sampleRepos);
  failing = false;
  await until(reader, state => state.error === '' && state.updated > failed.updated);
  await reader.cancel();
});

test('a settings file that breaks while the dashboard runs does not stop the scan', async t => {
  const checkout = await fixture();
  const directory = join(checkout, 'data');
  const app = await launch([], { checkout, directory, build: async () => {}, browser: () => {} });
  assert.ok(app);
  t.after(() => app.close().catch(() => {}));
  const read = async () => await (await fetch(`http://127.0.0.1:${app.port}/api/state`,
    { headers: { 'X-Dashboard-Token': app.token } })).json() as State;
  await writeFile(join(directory, 'settings.json'), '{"ci":{"attempts":99}}');
  const before = (await read()).updated;
  let state = await read();
  for (let tries = 0; tries < 100 && state.updated === before && !state.error; tries++) {
    await setTimeout(100);
    state = await read();
  }
  assert.equal(state.error, '');
  assert.notEqual(state.updated, before);
});

test('home view is saved per machine', async t => {
  const checkout = await fixture();
  const directory = join(checkout, 'data');
  const settings = await loadSettings(directory, checkout);
  await saveSettings(directory, { ...settings, future: 42 }, checkout);
  const app = await launch([], { checkout, directory, build: async () => {}, browser: () => {} });
  assert.ok(app);
  t.after(() => app.close().catch(() => {}));
  const url = `http://127.0.0.1:${app.port}`;
  const post = (body: string, token: string = app.token, type = 'application/json') => fetch(url + '/api/home-view', {
    method: 'POST', body, headers: { 'X-Dashboard-Token': token, 'Content-Type': type },
  }).then(response => response.status);
  assert.equal(await post('{"view":"solar"}', ''), 403);
  for (const body of ['{', 'null', '{"view":"grid"}', `{"view":"solar","pad":"${'x'.repeat(2000)}"}`]) {
    assert.equal(await post(body), 400);
  }
  assert.equal(await post('{"view":"solar"}', app.token, 'text/plain'), 400);
  assert.equal((await loadSettings(directory, checkout)).homeView, 'list');
  assert.equal(await post('{"view":"solar"}'), 204);
  const saved = await loadSettings(directory, checkout);
  assert.equal(saved.homeView, 'solar');
  assert.equal(saved.future, 42);
  const state = await (await fetch(url + '/api/state', { headers: { 'X-Dashboard-Token': app.token } })).json();
  assert.equal(state.homeView, 'solar');
  await app.close();
});

test('client routes fall back to index', async t => {
  const web = await fixture();
  await writeFile(join(web, 'index.html'), 'page', 'utf8');
  const app = await serve({ web, port: 0, sample: true, repos: async () => sampleRepos });
  t.after(app.close);
  const url = `http://127.0.0.1:${app.port}`;
  assert.equal(await (await fetch(url + '/repos')).text(), 'page');
  assert.equal((await fetch(url + '/missing.js')).status, 404);
  assert.equal((await fetch(url + '/%2e%2e%2fsecret')).status, 403);
});

test('merge asks the shared path and refuses blocked or changed PRs; search returns matching issues', async t => {
  const web = await fixture();
  const samples = sampleSnapshot(Date.now());
  const merged: number[] = [], confirmed: unknown[] = [];
  let refuse = false;
  const app = await serve({
    web, port: 0, sample: true, repos: async () => sampleRepos, snapshot: async () => ({ repos: samples }),
    actions: { ...sampleActions, merge: async (_repo, number, _head, untested) => {
      if (refuse) throw new Refused('changed since it was checked');
      merged.push(number); confirmed.push(untested);
      return { merged: true, message: `Merged #${number}` };
    } },
  });
  t.after(app.close);
  const post = async (path: string, body: object, token = app.token) => {
    const response = await fetch(`http://127.0.0.1:${app.port}${path}`, {
      method: 'POST', body: JSON.stringify(body), headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const good = { folder: 'garden', number: 8, head: 'sample-8' };
  assert.equal((await post('/api/merge', good, '')).status, 403);
  assert.equal((await post('/api/merge', {})).status, 400);
  assert.equal((await post('/api/merge', { ...good, folder: 'none' })).status, 404);
  assert.equal((await post('/api/merge', { ...good, number: 99 })).status, 404);
  assert.equal((await post('/api/merge', { ...good, number: 10, head: 'sample-10' })).status, 409);
  assert.equal((await post('/api/merge', { ...good, head: 'old' })).status, 409);
  assert.deepEqual(merged, []);
  assert.deepEqual(await post('/api/merge', good), { status: 200, body: { merged: true, message: 'Merged #8' } });
  assert.deepEqual(merged, [8]);
  assert.equal((await post('/api/merge', { ...good, untested: 'yes' })).status, 400);
  await post('/api/merge', { ...good, untested: true });
  assert.deepEqual(confirmed, [undefined, true]);
  refuse = true;
  assert.deepEqual(await post('/api/merge', good), { status: 409, body: { message: 'changed since it was checked' } });
  assert.deepEqual(await sampleActions.merge(samples[1], 8, 'sample-8'), { merged: false, message: 'Sample data: nothing merged' });

  for (const query of ['', '  ', 'x'.repeat(257)]) {
    assert.equal((await post('/api/search', { folder: 'garden', query })).status, 400);
  }
  assert.equal((await post('/api/search', { folder: 'none', query: 'season' })).status, 404);
  const found = await post('/api/search', { folder: 'garden', query: 'season picker' });
  assert.deepEqual(found.body.issues.map((issue: { number: number; inWork: boolean }) => [issue.number, issue.inWork]), [[9, false]]);
});

test('a PR being merged is not merged twice', async t => {
  const web = await fixture();
  const samples = sampleSnapshot(Date.now());
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const app = await serve({
    web, port: 0, sample: true, repos: async () => sampleRepos, snapshot: async () => ({ repos: samples }),
    actions: { ...sampleActions, merge: async () => { calls++; started.resolve(); await release.promise; return { merged: true, message: 'Merged #8' }; } },
  });
  t.after(app.close);
  const post = () => fetch(`http://127.0.0.1:${app.port}/api/merge`, {
    method: 'POST', body: JSON.stringify({ folder: 'garden', number: 8, head: 'sample-8' }),
    headers: { 'X-Dashboard-Token': app.token, 'Content-Type': 'application/json' },
  }).then(async response => { await response.text(); return response.status; });
  const first = post();
  await started.promise;
  assert.equal(await post(), 409);
  release.resolve();
  assert.equal(await first, 200);
  assert.equal(calls, 1);
});

test('inbox follows each scan', async t => {
  const web = await fixture();
  let repos = sampleSnapshot(Date.now());
  const app = await serve({ web, port: 0, sample: true, repos: async () => sampleRepos,
    snapshot: async () => ({ repos }), scanInterval: 30 });
  t.after(app.close);
  const headers = { 'X-Dashboard-Token': app.token };
  const url = `http://127.0.0.1:${app.port}`;
  const first = await (await fetch(url + '/api/state', { headers })).json() as State;
  assert.deepEqual(first.inbox.map(item => item.kind), ['ci-failing', 'batch-limit', 'batch', 'pr-ready', 'batch', 'ci-failing', 'conflict']);
  repos = [];
  const events = (await fetch(url + '/api/events', { headers })).body!.getReader();
  await until(events, state => state.inbox.length === 0);
  await events.cancel();
});

test('sample repos carry setup data', async () => {
  const baseline = await loadBaseline(fileURLToPath(new URL('../../', import.meta.url)));
  const [atlas, garden, workbench] = sampleRepos.map(repo => sampleSetup(repo, baseline));
  assert.equal(atlas.differences, 0);
  const differing = (setup: typeof garden) =>
    setup.sections.flatMap(section => section.items).filter(item => item.differs).map(item => item.label);
  assert.deepEqual(differing(garden), ['Workflow CI', 'Check commands', 'Local-only tests']);
  assert.ok(differing(workbench).includes('System'));
});

test('preview opens a screen address', async t => {
  const web = await fixture();
  const app = await serve({ web, port: 0, sample: true, preview: true, repos: async () => sampleRepos });
  t.after(() => app.close());
  const location = async (query: string) =>
    (await fetch(`http://127.0.0.1:${app.port}/${query}`, { redirect: 'manual' })).headers.get('location');
  const open = (path: string) => location(`?open=${encodeURIComponent(path)}`);
  assert.equal(await open('/repos/atlas?pane=setup'), `/repos/atlas?pane=setup#${app.token}`);
  for (const bad of ['//host', 'https://host/', '/a\\b', '/\r\nX: y', '/' + 'a'.repeat(201), 'repos']) {
    assert.equal(await open(bad), `/index.html#${app.token}`, bad);
  }
  assert.equal(await location(''), `/index.html#${app.token}`);
});

test('update starts a run, refuses a second one and needs the token', async t => {
  const web = await fixture();
  const asked: (string | undefined)[] = [];
  const app = await serve({ port: 0, fixed: true, web, sample: false, repos: async () => [],
    update: async tool => {
      asked.push(tool);
      return tool === 'codex' ? { status: 409, message: 'An update is already running' } : { status: 202, message: 'Update started' };
    } });
  t.after(() => app.close());
  const post = (body: string, token: string = app.token) => fetch(`http://127.0.0.1:${app.port}/api/update`, {
    method: 'POST', body, headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
  });
  assert.equal((await post('{}', '')).status, 403);
  for (const body of ['{', '{"tool":1}']) assert.equal((await post(body)).status, 400);
  assert.equal((await post('{}')).status, 202);
  assert.deepEqual(await (await post('{"tool":"codex"}')).json(), { message: 'An update is already running' });
  assert.deepEqual(asked, [undefined, 'codex']);
});

test('sample tools update nothing and fill the Inbox', async () => {
  assert.deepEqual(await sampleUpdate(), { status: 200, message: 'Sample data: nothing updated' });
  assert.deepEqual(inboxItems({ repos: [], tools: sampleTools() }).map(item => item.kind), ['update-failed']);
});

test('settings reject an agents entry that is not an object', async () => {
  const checkout = join(await fixture(), 'dev-mods');
  const settings = defaults(checkout);
  for (const claude of [true, { enabled: 'yes' }]) {
    await assert.rejects(saveSettings(join(checkout, 'data'), { ...settings, agents: { claude } }, checkout), /agents\.claude/);
  }
});

test('starts and agent actions check the request, the issue and a live agent', async t => {
  const web = await fixture();
  const asked: unknown[] = [];
  const session = { host: 'claude', id: 'one', state: 'working', group: 'working', last: 'working', at: 0, repo: 'garden',
    issue: 7, limited: false } as const;
  const app = await serve({
    web, port: 0, sample: true, repos: async () => sampleRepos,
    snapshot: async () => ({ repos: sampleSnapshot(Date.now()), sessions: [session, { ...session, id: 'two', issue: 9, limited: true },
      // Finished work whose process still runs blocks a second start; an ended session does not.
      { ...session, id: 'three', issue: 4, group: 'completed', phase: 'done' },
      { ...session, id: 'four', issue: 9, group: 'completed', state: 'ended' }] }),
    agents: {
      start: async ({ repo, issue, ...request }) => {
        if (request.context === 'break') throw new Error('bug');
        asked.push([repo.folder, issue.number, request]);
        return { status: 200, body: { message: 'Started' } };
      },
      act: async (...request) => { asked.push(request); return { status: 200, body: { message: 'Done' } }; },
    },
  });
  t.after(app.close);
  const post = async (path: string, body: object, token = app.token) => {
    const response = await fetch(`http://127.0.0.1:${app.port}${path}`, { method: 'POST', body: JSON.stringify(body),
      headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' } });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const good = { folder: 'garden', number: 9, action: 'work', host: 'claude' };
  assert.equal((await post('/api/start', good, '')).status, 403);
  for (const bad of [{ action: 'delete' }, { action: 'plan' }, { host: 'agy' }, { number: '9' }, { context: 'a\nb' }, { context: 'x'.repeat(301) },
    { context: '' }]) {
    assert.equal((await post('/api/start', { ...good, ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await post('/api/start', { ...good, folder: 'none' })).status, 404);
  assert.equal((await post('/api/start', { ...good, number: 99 })).status, 404);
  const busy = await post('/api/start', { ...good, number: 7 });
  assert.deepEqual([busy.status, busy.body.message], [409, 'An agent already works on #7. Open it in the Agents tab.']);
  assert.equal((await post('/api/start', { ...good, number: 4 })).status, 409);
  assert.deepEqual(asked, []);
  assert.equal((await post('/api/start', { ...good, context: 'Read the review' })).status, 200);
  assert.equal((await post('/api/start', { ...good, action: 'resume', host: 'codex' })).status, 200);
  assert.equal((await post('/api/start', { ...good, context: 'break' })).status, 500);
  assert.equal((await post('/api/agent', { host: 'claude', id: 'one', action: 'rm' })).status, 400);
  assert.equal((await post('/api/agent', { host: 'claude', id: 'one', action: 'stop' }, '')).status, 403);
  assert.deepEqual(await post('/api/agent', { host: 'claude', id: 'one', action: 'stop' }), { status: 200, body: { message: 'Done' } });
  assert.deepEqual(asked, [
    ['garden', 9, { action: 'work', host: 'claude', context: 'Read the review' }],
    ['garden', 9, { action: 'resume', host: 'codex', context: undefined }],
    ['claude', 'one', 'stop'],
  ]);
});

test('answers, replies and mockup decisions are checked, passed on and shown at once', async t => {
  const web = await fixture();
  const samples = sampleSnapshot(Date.now());
  const asked: unknown[] = [];
  let scans = 0;
  const done = { status: 200, body: { message: 'Done' } };
  const app = await serve({
    web, port: 0, repos: async () => sampleRepos, scanInterval: 3_600_000,
    snapshot: async () => { scans++; return { repos: samples }; },
    actions: { ...sampleActions, reviewMockups: async (_repo, number, review) => {
      if (review.comment === 2) throw new Outdated('Newer mockups were posted.');
      asked.push([number, review]);
      return { ok: true, message: 'Posted' };
    } },
    agents: { ...sampleAgents, answer: async (...request) => { asked.push(request); return done; }, reply: async (...request) => { asked.push(request); return done; } },
  });
  t.after(app.close);
  const post = async (path: string, body: object, token = app.token) => {
    const response = await fetch(`http://127.0.0.1:${app.port}${path}`, { method: 'POST', body: JSON.stringify(body),
      headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' } });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const who = { host: 'claude', id: 'one' };
  const answer = { ...who, ask: 'q' };
  const reply = { ...who, at: 5, text: ' Go\r\non ' };
  const review = { ...who, at: 5, folder: 'garden', number: 9, comment: 1, approve: true, text: '' };
  const picture = { folder: 'garden', number: 9, comment: 1, index: 0 };
  for (const [path, body] of [['answer', { ...answer, allow: true }], ['reply', reply], ['mockups', picture], ['mockup-image', picture], ['mockup-review', review]] as const) {
    assert.equal((await post(`/api/${path}`, body, '')).status, 403);
    assert.equal((await post(`/api/${path}`, {})).status, 400);
  }
  for (const [path, body] of [
    ['answer', answer], ['answer', { ...answer, allow: true, answers: { a: ['b'] } }], ['answer', { ...answer, allow: true, reason: 'x' }],
    ['answer', { ...answer, allow: false, reason: ' ' }], ['answer', { ...answer, answers: { a: 'b' } }], ['answer', { ...answer, answers: { a: [''] } }],
    ['answer', { ...answer, host: 'agy', allow: true }], ['reply', { ...reply, text: ' ' }], ['reply', { ...reply, text: 'x'.repeat(8001) }],
    ['reply', { ...reply, text: 'a\0b' }], ['reply', { ...reply, at: '5' }], ['reply', { ...reply, ends: false }], ['mockup-review', { ...review, ends: 1 }], ['mockup-image', { ...picture, index: -1 }],
    ['mockup-review', { ...review, approve: false }], ['mockup-review', { ...review, approve: 'yes' }], ['mockup-review', { ...review, host: 'agy' }],
  ] as const) assert.equal((await post(`/api/${path}`, body)).status, 400, JSON.stringify([path, body]).slice(0, 200));
  assert.equal((await post('/api/mockups', { ...picture, folder: 'none' })).status, 404);
  assert.deepEqual(asked, []);

  const before = scans;
  assert.deepEqual(await post('/api/answer', { ...answer, answers: { Which: ['Red', 'Blue'] } }), done);
  assert.equal((await post('/api/answer', { ...answer, allow: false, reason: 'Not now' })).status, 200);
  assert.equal((await post('/api/reply', reply)).status, 200);
  assert.equal((await post('/api/reply', { ...reply, ends: true })).status, 200);
  assert.equal((await post('/api/mockup-review', review)).status, 200);
  assert.deepEqual(asked, [
    ['claude', 'one', 'q', { answers: { Which: ['Red', 'Blue'] } }], ['claude', 'one', 'q', { allow: false, reason: 'Not now' }],
    ['claude', 'one', 5, 'Go\non', undefined, undefined], ['claude', 'one', 5, 'Go\non', true, undefined],
    [9, { comment: 1, approve: true, text: '', host: 'claude', id: 'one', at: 5, ends: undefined }],
  ]);
  while (scans === before) await setTimeout(5);
  assert.deepEqual(await post('/api/mockup-review', { ...review, comment: 2 }),
    { status: 409, body: { message: 'Newer mockups were posted.', outdated: true } });
  assert.equal((await post('/api/mockups', picture)).body.images.length, 2);
  assert.equal((await post('/api/mockup-image', picture)).body.type, 'image/svg+xml');
});

test('session starts are checked, and the prompt goes on as it was typed', async t => {
  const web = await fixture();
  const samples = sampleSnapshot(Date.now());
  const asked: unknown[] = [];
  const app = await serve({ web, port: 0, repos: async () => sampleRepos, scanInterval: 3_600_000, snapshot: async () => ({ repos: samples }),
    agents: { ...sampleAgents, startSession: async ({ repo, ...rest }) => { asked.push([repo.folder, rest]); return { status: 200, body: { message: 'Done' } }; } } });
  t.after(() => app.close());
  const post = (body: object, token = app.token) => fetch(`http://127.0.0.1:${app.port}/api/session-start`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Dashboard-Token': token }, body: JSON.stringify(body) }).then(response => response.status);
  const good = { folder: 'garden', host: 'claude' };
  assert.equal(await post(good, ''), 403);
  for (const bad of [{ host: 'agy' }, { folder: 1 }, { prompt: 5 }, { prompt: null }, { prompt: 'x'.repeat(8001) }, { prompt: 'a\0' }, { share: '..' },
    { model: '-x' }, { model: 5 }, { model: '' }, { effort: 'High' }, { effort: null }]) {
    assert.equal(await post({ ...good, ...bad }), 400, JSON.stringify(bad).slice(0, 50));
  }
  assert.equal(await post({ ...good, folder: 'none' }), 404);
  assert.deepEqual(asked, []);
  for (const more of [{}, { prompt: ' \n' }, { prompt: ' -a\r\n"b" \n', host: 'codex' }, { model: 'opus[1m]', effort: 'low' }]) assert.equal(await post({ ...good, ...more }), 200);
  assert.deepEqual(asked, [['garden', { host: 'claude', prompt: '' }], ['garden', { host: 'claude', prompt: '' }],
    ['garden', { host: 'codex', prompt: ' -a\r\n"b" \n' }], ['garden', { host: 'claude', prompt: '', model: 'opus[1m]', effort: 'low' }]]);
});

test('sample mode starts nothing', async () => {
  const [, garden] = sampleSnapshot(Date.now());
  assert.deepEqual(await sampleAgents.startSession({ repo: garden, host: 'claude', prompt: 'x' }), { status: 200, body: { message: 'Sample data: nothing started' } });
  assert.deepEqual(await sampleAgents.start({ repo: garden, action: 'work', host: 'claude', issue: garden.issues![0] }),
    { status: 200, body: { message: 'Sample data: nothing started' } });
});

test('Ctrl+C names running Codex agents before it stops them', () => {
  let names = ['orchard-7', 'orchard-8'];
  let now = 0;
  const said: string[] = [];
  let stops = 0;
  const press = interrupter(() => names, () => { stops++; }, text => said.push(text), () => now);
  press();
  assert.match(said[0], /orchard-7, orchard-8.*Ctrl\+C again within 10 seconds/);
  assert.deepEqual(['orchard-7', 'orchard: New session', 'orchard: Token abc123 fails'].map(name => wordless(name)), ['orchard-7', 'orchard: New session', 'orchard: Codex session']);
  now = 10_000;
  press();
  assert.deepEqual([said.length, stops], [2, 0]);
  now = 12_000;
  press();
  assert.equal(stops, 1);
  names = [];
  interrupter(() => names, () => { stops++; }, text => said.push(text), () => now)();
  assert.deepEqual([said.length, stops], [2, 2]);
});

test('changes, commit, push and cleanup routes', async t => {
  const web = await fixture();
  const samples = sampleSnapshot(Date.now());
  const committed: string[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const app = await serve({
    web, port: 0, sample: true, repos: async () => sampleRepos, snapshot: async () => ({ repos: samples }),
    actions: { ...sampleActions,
      commit: async (_repo, request) => { committed.push(request.message); return { ok: true, message: 'Committed' }; },
      push: async () => { started.resolve(); await release.promise; throw new Refused('main moved'); } },
  });
  t.after(app.close);
  const post = async (path: string, body: object, token = app.token) => {
    const response = await fetch(`http://127.0.0.1:${app.port}${path}`, {
      method: 'POST', body: JSON.stringify(body), headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const good = { folder: 'garden', head: 'sample-head', files: ['.env'], message: 'x', secrets: ['.env'] };
  for (const path of ['/api/changes', '/api/commit', '/api/push', '/api/cleanup']) {
    assert.equal((await post(path, good, '')).status, 403, path);
    assert.equal((await post(path, {})).status, 400, path);
    assert.equal((await post(path, { ...good, folder: 'none' })).status, 404, path);
  }
  assert.equal((await post('/api/changes', { folder: 'garden' })).body.files.length, 3);
  assert.equal((await post('/api/commit', { ...good, files: 'all' })).status, 400);
  const long = 'x'.repeat(40_000);
  assert.equal((await post('/api/commit', { ...good, message: long })).status, 200);
  assert.equal((await post('/api/commit', { ...good, message: long + long })).status, 400);
  assert.deepEqual(committed, [long]);
  assert.equal((await post('/api/cleanup', { folder: 'garden' })).body.items.length, 4);
  assert.equal((await post('/api/cleanup', { folder: 'garden', ids: [] })).status, 400);

  const pushing = post('/api/push', { folder: 'garden', head: 'sample-head' });
  await started.promise;
  assert.deepEqual(await post('/api/commit', good), { status: 409, body: { message: 'garden is busy' } });
  release.resolve();
  assert.deepEqual(await pushing, { status: 409, body: { message: 'main moved' } });
  assert.deepEqual(await sampleActions.commit(samples[1], good), { ok: false, message: 'Sample data: nothing committed' });
  assert.deepEqual(await sampleActions.push(samples[1], good), { ok: false, message: 'Sample data: nothing pushed' });
  assert.deepEqual(await sampleActions.cleanupRun(samples[1], []), { lines: ['Sample data: nothing removed'] });
});

test('settings validate planets', async () => {
  const root = await fixture();
  const checkout = join(root, 'dev-mods');
  const directory = join(root, 'data');
  const planets = { atlas: { style: 'not-yet-drawn', extra: true } };
  await saveSettings(directory, { ...defaults(checkout), planets }, checkout);
  assert.deepEqual((await loadSettings(directory, checkout)).planets, planets);
  for (const atlas of ['earth', {}, { style: 3 }]) {
    await assert.rejects(saveSettings(directory, { ...defaults(checkout), planets: { atlas } as never }, checkout),
      /planets\.atlas/);
  }
});

test('planet choice saves, swaps the sun and reaches the page', async t => {
  const web = await fixture();
  const saved: string[] = [];
  const serveWith = async (setPlanet?: Parameters<typeof serve>[0]['setPlanet']) => {
    const app = await serve({ port: 0, web, sample: true, repos: async () => sampleRepos,
      planets: { garden: { style: 'sun' } }, setPlanet });
    t.after(app.close);
    const url = `http://127.0.0.1:${app.port}`;
    return {
      post: (body: string, token: string = app.token) => fetch(url + '/api/planet', {
        method: 'POST', headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' }, body }),
      planets: async () => (await (await fetch(url + '/api/state',
        { headers: { 'X-Dashboard-Token': app.token } })).json() as State).planets,
    };
  };
  const memory = await serveWith();
  const choice = JSON.stringify({ folder: 'atlas', style: 'sun' });
  assert.equal((await memory.post(choice, 'wrong')).status, 403);
  for (const body of ['nope', '{"folder":"missing","style":"earth"}', '{"folder":"atlas","style":"cheese"}']) {
    assert.equal((await memory.post(body)).status, 400, body);
  }
  assert.equal((await memory.post(choice)).status, 204);
  const planets = await memory.planets();
  assert.equal(planets.atlas.style, 'sun');
  assert.notEqual(planets.garden.style, 'sun');

  const stored = await serveWith(async (folder, style) => {
    saved.push(`${folder}:${style}`);
    return { [folder]: { style } };
  });
  assert.equal((await stored.post(choice)).status, 204);
  assert.deepEqual(saved, ['atlas:sun']);
  assert.deepEqual(await stored.planets(), { atlas: { style: 'sun' } });
});

test('a saved planet swaps the sun on disk and keeps other settings', async () => {
  const checkout = await fixture();
  const directory = join(checkout, 'data');
  const planets = { atlas: { style: 'mars' }, garden: { style: 'sun' } };
  await saveSettings(directory, { ...defaults(checkout), planets, future: 42 }, checkout);
  await savePlanet(directory, checkout, 'atlas', 'sun');
  const saved = await loadSettings(directory, checkout);
  assert.deepEqual(saved.planets, { atlas: { style: 'sun' }, garden: { style: 'mars' } });
  assert.equal(saved.future, 42);
});

test('merge ready checks the request', async t => {
  const web = await fixture();
  const samples = sampleSnapshot(Date.now());
  const started: (number[] | undefined)[] = [];
  const app = await serve({
    web, port: 0, sample: true, repos: async () => sampleRepos, snapshot: async () => ({ repos: samples }),
    actions: { ...sampleActions, mergeReady: async (_repo, prs) => {
      if (!prs) throw new Refused('Merge ready is not running in garden');
      started.push(prs.map(pr => pr.number));
      return { message: 'started' };
    } },
  });
  t.after(app.close);
  const post = async (body: object, token = app.token) => {
    const response = await fetch(`http://127.0.0.1:${app.port}/api/merge-ready`, {
      method: 'POST', body: JSON.stringify(body), headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const good = { folder: 'garden', prs: [{ number: 8, head: 'sample-8' }] };
  assert.equal((await post(good, '')).status, 403);
  for (const bad of [{}, { folder: 'garden' }, { folder: 'garden', prs: [] }, { ...good, stop: true }, { ...good, stop: false },
    { folder: 'garden', prs: [{ number: 8 }] }, { folder: 'garden', prs: [null] }]) assert.equal((await post(bad)).status, 400);
  assert.equal((await post({ ...good, folder: 'none' })).status, 404);
  // A draft, an unknown one, an old head and merge:auto.
  for (const [number, head] of [[10, 'sample-10'], [99, 'x'], [8, 'old']]) {
    assert.equal((await post({ folder: 'garden', prs: [{ number, head }] })).status, 409);
  }
  const { labels } = samples[1].prs![0];
  samples[1].prs![0].labels = ['merge:auto'];
  assert.equal((await post(good)).status, 409);
  samples[1].prs![0].labels = labels;
  samples[1].prs![0].author = 'dependabot';
  assert.equal((await post(good)).status, 409);
  samples[1].prs![0].author = 'sample';
  assert.deepEqual(started, []);
  assert.deepEqual(await post({ ...good, prs: [...good.prs, ...good.prs] }), { status: 200, body: { message: 'started' } });
  assert.deepEqual(started, [[8]]);
  assert.deepEqual(await post({ folder: 'garden', stop: true }), { status: 409, body: { message: 'Merge ready is not running in garden' } });
  assert.deepEqual(await sampleActions.mergeReady(samples[1], []), { message: 'Sample data: nothing merged' });
});

test('batch checks the request', async t => {
  const web = await fixture();
  const asked: unknown[] = [];
  const app = await serve({
    web, port: 0, sample: true, repos: async () => sampleRepos, snapshot: async () => ({ repos: sampleSnapshot(Date.now()) }),
    actions: { ...sampleActions, batch: async (repo, request) => {
      asked.push([repo.folder, request]);
      if (!request) return { message: 'stopped' };
      throw new Refused('These issues wait for each other');
    } },
  });
  t.after(app.close);
  const post = async (body: object, token = app.token) => {
    const response = await fetch(`http://127.0.0.1:${app.port}/api/batch`, {
      method: 'POST', body: JSON.stringify(body), headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const good = { folder: 'garden', numbers: [9], host: 'codex' };
  assert.equal((await post(good, '')).status, 403);
  for (const bad of [{ numbers: [] }, { numbers: [9, 9] }, { numbers: ['9'] }, { numbers: [0] }, { numbers: Array.from({ length: 51 }, (_, i) => i + 1) },
    { numbers: undefined }, { host: 'agy' }, { preview: false }, { stop: true }, { stop: false }, { folder: 3 }, { auto: false }, { auto: 'yes' }]) {
    assert.equal((await post({ ...good, ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await post({ ...good, folder: 'none' })).status, 404);
  assert.deepEqual(asked, []);
  assert.deepEqual(await post(good), { status: 409, body: { message: 'These issues wait for each other' } });
  await post({ ...good, preview: true });
  await post({ ...good, auto: true });
  assert.deepEqual(await post({ folder: 'garden', stop: true }), { status: 200, body: { message: 'stopped' } });
  assert.deepEqual(asked, [['garden', { numbers: [9], host: 'codex', preview: false }], ['garden', { numbers: [9], host: 'codex', preview: true }],
    ['garden', { numbers: [9], host: 'codex', auto: true, preview: false }], ['garden', undefined]]);
  const resolve = { folder: 'garden', id: 'b', affected: [9, 10], defer: 9 };
  for (const bad of [{ id: '' }, { stop: true }, { defer: 10 }, { numbers: [9] }, { affected: [9, 9] }, { affected: [] }, { preview: true }]) {
    assert.equal((await post({ ...resolve, ...bad })).status, 400);
  }
  assert.equal((await post(resolve, '')).status, 403);
  assert.equal((await post(resolve)).status, 409);
  assert.deepEqual(asked.at(-1), ['garden', { id: 'b', affected: [9, 10], defer: 9 }]);
  assert.equal((await post({ ...resolve, defer: undefined, stop: true })).status, 409);
  assert.deepEqual(asked.at(-1), ['garden', { id: 'b', affected: [9, 10], stop: true }]);
});

test('sample batches start nothing', async () => {
  const [atlas, garden] = sampleSnapshot(Date.now());
  const request = { numbers: [2, 16], host: 'claude' as const, preview: true };
  const plan = await sampleActions.batch(atlas, request);
  assert.deepEqual('issues' in plan && plan.issues.map(issue => [issue.number, issue.lane]), [[2, 0], [16, 1]]);
  const alone = await sampleActions.batch(atlas, { ...request, numbers: [16] });
  assert.deepEqual('issues' in alone && [alone.warnings, alone.add], [['#16 depends on #2, which is open and not in the batch'], [2]]);
  assert.deepEqual(await sampleActions.batch(atlas, { ...request, preview: false }), { message: 'Sample data: nothing started' });
  assert.deepEqual(await sampleActions.batch(garden), { message: 'Sample data: nothing stopped' });
  assert.deepEqual(new Set(garden.batch!.issues.map(issue => issue.status)), new Set(['running', 'done', 'asks', 'waiting']));
});

test('ci settings default, validate and keep unknown keys', async () => {
  const directory = await fixture();
  const save = (ci: unknown) => saveSettings(directory, { ...defaults(directory), ci } as never, directory);
  assert.deepEqual(ciSettings(defaults(directory)), { autoFix: true, attempts: 2 });
  assert.equal('ci' in defaults(directory), false);
  await save({ autoFix: false, attempts: 0, later: 1 });
  const loaded = await loadSettings(directory, directory);
  assert.deepEqual(loaded.ci, { autoFix: false, attempts: 0, later: 1 });
  assert.deepEqual(ciSettings(loaded), { autoFix: false, attempts: 0 });
  for (const [ci, key] of [[1, 'ci'], [{ autoFix: 'no' }, 'ci.autoFix'], [{ attempts: 11 }, 'ci.attempts'],
    [{ attempts: 1.5 }, 'ci.attempts']] as const) {
    await assert.rejects(save(ci), new RegExp(`Invalid settings.json key: ${key.replace('.', '\\.')}$`));
  }
});

test('conflict settings default and validate', async () => {
  const directory = await fixture();
  assert.deepEqual(conflictSettings(defaults(directory)), { autoFix: true, attempts: 5 });
  assert.deepEqual(conflictSettings({ conflicts: { autoFix: false, attempts: 1 } }), { autoFix: false, attempts: 1 });
  for (const conflicts of [{ autoFix: 1 }, { attempts: -1 }]) {
    await assert.rejects(saveSettings(directory, { ...defaults(directory), conflicts } as never, directory),
      new RegExp(`Invalid settings.json key: conflicts\\.${Object.keys(conflicts)[0]}$`));
  }
});

test('sample mode starts no CI fix', async t => {
  const checkout = await fixture();
  let made = 0;
  const app = await launch(['--sample', '--port', '4187'], { checkout, directory: join(checkout, 'data'),
    build: async () => {}, browser: () => {}, tools: () => { made++; throw Error('No tools in sample mode'); } });
  assert.ok(app);
  t.after(app.close);
  const state = await (await fetch(`http://127.0.0.1:${app.port}/api/state`,
    { headers: { 'X-Dashboard-Token': app.token } })).json() as State;
  assert.equal(made, 0);
  // Only the made-up fix that shows what one looks like.
  assert.deepEqual(state.repos.flatMap(repo => repo.ciFixes ?? []).map(fix => [fix.pr, fix.stage]), [[10, 'fixing']]);
});

/** A drop as the page sends it: the manifest, then the bytes. */
const dropping = (items: object[], data: string, more: object = {}) => `${JSON.stringify({ ...more, items })}\n${data}`;
const plain = (name: string, size: number) => ({ name, folder: false, files: [{ path: [], size }] });

test('dropped files need the token and never reach the console', async t => {
  const web = await fixture();
  const said: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { said.push(args.join(' ')); });
  const samples = sampleSnapshot(Date.now());
  const sent: unknown[] = [];
  const shares = new Shares(web, { protect: async () => true });
  const done = { status: 200, body: { message: 'Done' } };
  const app = await serve({ web, port: 0, sample: true, repos: async () => sampleRepos, snapshot: async () => ({ repos: samples }), shares,
    agents: { ...sampleAgents, start: async ({ share, context }) => { sent.push(['start', share, context]); return done; },
      answer: async (...args) => { sent.push(args); return done; }, reply: async (...args) => { sent.push(args); return done; } } });
  t.after(app.close);
  const post = async (path: string, body: string | object, { token = app.token, type = 'application/x-dev-mods-share' } = {}) => {
    const json = typeof body !== 'string';
    const response = await fetch(`http://127.0.0.1:${app.port}${path}`, { method: 'POST', body: json ? JSON.stringify(body) : body,
      headers: { 'X-Dashboard-Token': token, 'Content-Type': json ? 'application/json' : type } });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const one = dropping([plain('secret plan.txt', 4)], 'data');
  assert.equal((await post('/api/share', one, { token: '' })).status, 403);
  assert.equal((await post('/api/share-remove', { share: '0'.repeat(16), item: 1 }, { token: '' })).status, 403);
  assert.equal((await post('/api/share', one, { type: 'text/plain' })).status, 400);
  assert.equal((await post('/api/share', 'secret plan')).status, 400);
  const foreign = await new Promise<number | undefined>((success, failure) => {
    const call = request({ port: app.port, host: '127.0.0.1', path: '/api/share', method: 'POST', headers: { Host: 'example.com',
      'X-Dashboard-Token': app.token } }, response => { response.resume(); success(response.statusCode); });
    call.on('error', failure).end(one);
  });
  assert.equal(foreign, 403);
  const refused = await post('/api/share', dropping([plain('aux.txt', 5_000_000)], 'x'.repeat(5_000_000)));
  assert.deepEqual([refused.status, /reserved/.test(refused.body.message)], [409, true]);

  const { status, body: { share, items } } = await post('/api/share', one);
  assert.deepEqual([status, items], [200, [{ id: 1, name: 'secret plan.txt', folder: false, files: 1, size: 4 }]]);
  assert.equal(await readFile(join(web, 'shares', share, 'files/1/secret plan.txt'), 'utf8'), 'data');
  const missing = await post('/api/share', dropping([plain('secret plan.txt', 4)], 'data', { share: '0'.repeat(16) }));
  assert.deepEqual([missing.status, missing.body.gone], [409, true]);

  const garden = samples.find(repo => repo.folder === 'garden')!;
  const start = { folder: 'garden', number: garden.issues!.find(issue => issue.number === 15)?.number ?? garden.issues![0].number, action: 'work', host: 'claude' };
  const who = { host: 'claude', id: 'one' };
  for (const [path, body] of [['start', { ...start, share: '../x' }], ['start', { ...start, share, context: 'x' }],
    ['reply', { ...who, at: 5, text: '' }], ['reply', { ...who, at: 5, text: 'x', share: 'x' }],
    ['answer', { ...who, ask: 'q', answers: { a: [] }, shares: { a: 'x' } }], ['answer', { ...who, ask: 'q', allow: true, shares: { a: share } }],
    ['share-remove', { share: '..', item: 1 }], ['share-remove', { share, item: 'a' }], ['share-remove', { share, item: 0 }]] as const) {
    assert.equal((await post(`/api/${path}`, body)).status, 400, JSON.stringify([path, body]));
  }
  assert.equal((await post('/api/start', { ...start, share })).status, 200);
  assert.equal((await post('/api/reply', { ...who, at: 5, text: '', share })).status, 200);
  assert.equal((await post('/api/reply', { ...who, at: 5, text: 'x', ends: true, share })).status, 200);
  assert.equal((await post('/api/answer', { ...who, ask: 'q', answers: { a: [] }, shares: { a: share } })).status, 200);
  assert.deepEqual(sent, [['start', share, undefined], ['claude', 'one', 5, '', undefined, share], ['claude', 'one', 5, 'x', true, share], ['claude', 'one', 'q', { answers: { a: [] }, shares: { a: share } }]]);
  assert.equal((await post('/api/share-remove', { share, item: 1 })).status, 200);
  assert.ok(!said.some(line => line.includes('secret plan') || line.includes('aux')), said.join('\n'));
});

test('sample mode keeps no dropped files', async t => {
  const directory = await fixture();
  let made = 0;
  const app = await launch(['--sample', '--port', '45181'], { directory, checkout: fileURLToPath(new URL('../../', import.meta.url)),
    build: async () => {}, browser: () => {}, tools: () => { made++; throw Error('No tools in sample mode'); } });
  t.after(() => app!.close());
  const post = (path: string, body: string, type: string) => fetch(`http://127.0.0.1:${app!.port}${path}`, { method: 'POST', body,
    headers: { 'X-Dashboard-Token': app!.token, 'Content-Type': type } }).then(async response => ({ status: response.status, body: await response.json() }));
  const drop = 'application/x-dev-mods-share';
  const first = await post('/api/share', dropping([plain('a.txt', 1)], 'x'), drop);
  const { share, items } = first.body;
  assert.deepEqual([first.status, items.length], [200, 1]);
  const second = await post('/api/share', dropping([plain('b.txt', 1)], 'x', { share }), drop);
  assert.ok(second.body.share === share && second.body.items[0].id > items[0].id);
  assert.equal((await post('/api/share', dropping([plain('..', 1)], 'x'), drop)).status, 409);
  assert.equal((await post('/api/share-remove', JSON.stringify({ share, item: items[0].id }), 'application/json')).status, 200);
  assert.deepEqual([made, await stat(join(directory, 'shares')).catch(() => 'none')], [0, 'none']);
});

/** Everything the server writes to its console meanwhile. */
function listen(t: { after: (run: () => void) => void }) {
  const said: string[] = [];
  const { error } = console;
  console.error = (...words: unknown[]) => { said.push(words.map(String).join(' ')); };
  t.after(() => { console.error = error; });
  return said;
}

test('review routes check the request', async t => {
  const web = await fixture();
  const samples = sampleSnapshot(Date.now());
  const asked: unknown[] = [];
  const state = { head: 'a', rev: 1, viewed: [] };
  const app = await serve({ web, port: 0, sample: true, repos: async () => sampleRepos, snapshot: async () => ({ repos: samples }), reviews: {
    open: async (_repo, number) => { if (number === 9) throw Error('secret words'); return { ...state, title: '', url: '', open: true, branch: '', base: '', commit: '', additions: 0, deletions: 0, changed: 0, files: [] }; },
    change: async (_repo, number, change) => { asked.push([number, change]); return state; },
    send: async (_repo, number, sent) => { if (sent.rev === 0) throw new Outdated('It moved on'); asked.push([number, sent]); return { ok: true, message: 'Sent' }; },
    resume: async (_repo, number, host) => { asked.push([number, host]); return number === 8 ? { status: 200, body: { message: 'On' } } : { status: 502, body: { message: 'It may still start' } }; },
  } });
  t.after(app.close);
  const said = listen(t);
  const post = async (path: string, body: object, token = app.token) => {
    const response = await fetch(`http://127.0.0.1:${app.port}/api/${path}`, { method: 'POST', body: JSON.stringify(body),
      headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' } });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const at = { folder: 'garden', number: 8 };
  const add = { type: 'add', head: 'abc', path: 'a b.py', side: 'LEFT', line: 3, body: 'Why?' };
  const send = { ...at, head: 'abc', rev: 1, summary: '' };
  for (const [path, body] of [['review', at], ['review-draft', { ...at, change: add }], ['review-send', send], ['review-resume', { ...at, host: 'claude' }]] as const) {
    assert.equal((await post(path, body, '')).status, 403);
    assert.equal((await post(path, {})).status, 400);
    assert.equal((await post(path, { ...body, number: '8' })).status, 400);
    assert.equal((await post(path, { ...body, folder: 'none' })).status, 404);
  }
  for (const change of [undefined, { type: 'x' }, { ...add, side: 'UP' }, { ...add, line: 1.5 }, { ...add, body: ' ' }, { ...add, body: 'x'.repeat(8001) }, { ...add, head: '../x' },
    { ...add, path: '' }, { type: 'edit', id: 'a', body: 'x' }, { type: 'remove', id: 1, rev: 1 }, { type: 'viewed', head: 'abc', path: 'a', on: 1 }, { type: 'discard' },
    { type: 'dismiss', reviews: [] }, { type: 'dismiss', reviews: ['1'] }]) {
    assert.equal((await post('review-draft', { ...at, change })).status, 400, JSON.stringify(change)?.slice(0, 80));
  }
  for (const body of [{ ...send, head: 'a b' }, { ...send, rev: -1 }, { ...send, summary: 'a\0' }]) assert.equal((await post('review-send', body)).status, 400);
  assert.equal((await post('review-resume', { ...at, host: 'agy' })).status, 400);
  assert.deepEqual(asked, []);

  assert.equal((await post('review', at)).status, 200);
  assert.equal((await post('review-draft', { ...at, change: { ...add, extra: 1 } })).status, 200);
  assert.deepEqual(await post('review-send', { ...send, summary: 'é'.repeat(65_000) }), { status: 200, body: { ok: true, message: 'Sent' } });
  assert.deepEqual(await post('review-send', { ...send, rev: 0 }), { status: 409, body: { message: 'It moved on', outdated: true } });
  assert.deepEqual(await post('review-resume', { ...at, host: 'codex' }), { status: 200, body: { message: 'On' } });
  assert.deepEqual(await post('review-resume', { ...at, number: 10, host: 'codex' }), { status: 409, body: { message: 'It may still start' } });
  assert.deepEqual(asked[0], [8, add]);
  assert.deepEqual(await post('review', { ...at, number: 9 }), { status: 502, body: { message: 'GitHub could not be read. Try again in a moment.' } });
  assert.deepEqual(said, ['Dashboard review: a request failed']);
  // The address of the diff view is the page's own, also for a folder with a dot.
  await writeFile(join(web, 'index.html'), 'page', 'utf8');
  assert.equal(await (await fetch(`http://127.0.0.1:${app.port}/repos/a.b/pulls/8`)).text(), 'page');
});

test('review comments stay out of the state and the console', async t => {
  const web = await fixture();
  const said = listen(t);
  const words = 'Quite private words';
  const { sampleReviews } = await import('../server/sampleReview.ts');
  const { GitHub } = await import('../server/github.ts');
  const { ReviewFiles, Reviews } = await import('../server/reviews.ts');
  const patch = '@@ -0,0 +1 @@\n+one';
  const github = new GitHub(() => async args => {
    const answer = args.includes('POST') ? `{"id": ${words}` : args[5].includes('/reviews?') ? `[{"id":1,"body":"${words}` : JSON.stringify(args[5].includes('/files?')
      ? [{ filename: 'a.py', status: 'added', sha: 's', additions: 1, deletions: 0, patch, contents_url: 'https://x.test/?ref=abc' }]
      : args[5].includes('/compare/') ? { merge_base_commit: { sha: 'b' } } : { head: { sha: 'abc', ref: 'topic' }, base: { sha: 'b', ref: 'main' }, changed_files: 1, state: 'open' });
    return { stdout: `HTTP/2 200 OK\r\n\r\n${answer}`, stderr: '', exitCode: 0 };
  });
  const reviews = new Reviews({ github, store: new ReviewFiles(web), agents: sampleAgents, look: async () => ({ sessions: [], read: true }), claudeOn: () => true, unavailable: () => undefined });
  const app = await serve({ web, port: 0, sample: true, repos: async () => sampleRepos, reviews,
    snapshot: async () => ({ repos: await Promise.all(sampleSnapshot(Date.now()).map(async repo => ({ ...repo, reviews: await reviews.state(repo) }))) }) });
  t.after(app.close);
  const post = async (path: string, body: object) => (await fetch(`http://127.0.0.1:${app.port}/api/${path}`, { method: 'POST', body: JSON.stringify({ folder: 'garden', number: 8, ...body }),
    headers: { 'X-Dashboard-Token': app.token, 'Content-Type': 'application/json' } })).json() as Promise<any>;
  await post('review', {});
  const { rev } = await post('review-draft', { change: { type: 'add', head: 'abc', path: 'a.py', side: 'RIGHT', line: 1, body: words } });
  const sent = await post('review-send', { head: 'abc', rev, summary: words });
  assert.match(sent.message, /did not say whether it took the review/);
  let text = '';
  while (!text.includes('"locked":true')) {
    text = await (await fetch(`http://127.0.0.1:${app.port}/api/state`, { headers: { 'X-Dashboard-Token': app.token } })).text();
    await setTimeout(5);
  }
  assert.ok(![text, JSON.stringify(sent), ...said].some(item => item.includes('private')), said.join('\n'));
  assert.ok(sampleReviews(0));
});

test('sample reviews post nothing', async () => {
  const { sampleReviews } = await import('../server/sampleReview.ts');
  const [atlas, garden] = sampleSnapshot(Date.now());
  const reviews = sampleReviews(Date.now());
  const { head, rev, draft, files } = await reviews.open(garden, 14);
  assert.deepEqual([files.length, draft!.comments.map(note => note.lost), draft!.newer], [5, [undefined, undefined, 'line'], { commits: 1 }]);
  assert.deepEqual(await reviews.send(garden, 14, { head, rev, summary: '' }), { ok: false, message: 'Sample data: nothing posted' });
  assert.equal((await reviews.open(garden, 14)).draft!.comments.length, 3);
  assert.equal((await reviews.open(garden, 8)).viewed.length, 2);
  assert.equal((await reviews.state(atlas))[0].waiting!.comments, 3);
  await assert.rejects(reviews.open(garden, 10), /Sample data/);
});

test('the next dashboard keeps the port, token and phone access of the one before, and opens no second page', async t => {
  const checkout = await fixture();
  const directory = join(checkout, 'data');
  const log: string[] = [];
  let end = () => {};
  const left: Handoff[] = [];
  let updates: Updates | undefined;
  const options = { checkout, directory, build: async () => 'first', browser: () => { log.push('browser'); }, say: () => {},
    tunnel: () => ({ name: async () => 'desk.tail1234.ts.net',
      open: async () => { log.push('route'); return { ended: new Promise<void>(done => { end = done; }) }; },
      close: async () => { end(); } }),
    next: async (handoff: Handoff) => { left.push(handoff); },
    tools: () => {
      updates = new Updates({ directory, checkout, adapters: [], context: { run: async () => ({ stdout: '', stderr: '', exitCode: 1 }), system: liveSystem() },
        working: () => false, plugins: async () => ({}), published: async () => ({}) });
      return { updates } as never;
    } };
  const read = async ({ port, token }: { port: number; token: string }) =>
    await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'X-Dashboard-Token': token } })).json() as State;
  const app = await launch(['--tailscale'], options);
  assert.ok(app);
  t.after(() => app.close().catch(() => {}));
  assert.equal((await read(app)).page, 'first');
  for (let tries = 0; !log.includes('route') && tries < 100; tries++) await setTimeout(10);
  await updates!.own!.restart();
  assert.deepEqual(left, [{ port: app.port, token: app.token, remote: true }]);
  await assert.rejects(fetch(`http://127.0.0.1:${app.port}/`));
  await assert.rejects(stat(join(directory, 'dashboard.lock')), { code: 'ENOENT' });

  log.length = 0;
  const next = await launch([], { ...options, build: async () => 'second', handoff: left[0] });
  assert.ok(next);
  t.after(() => next.close().catch(() => {}));
  assert.deepEqual([next.port, next.token, (await read(app)).page], [app.port, app.token, 'second']);
  for (let tries = 0; !log.includes('route') && tries < 100; tries++) await setTimeout(10);
  assert.deepEqual(log, ['route']);
  await next.close();
});

test('a dismissed cache warning stays away, also after a restart, until the agent took another turn', async t => {
  const web = await fixture();
  let idleSince = 1;
  const row = () => ({ host: 'claude', id: 'one', state: 'finished', group: 'review', last: 'finished', at: idleSince, idleSince,
    repo: 'garden', limited: false, actions: ['transcript'], cache: { expiresAt: 3, warnedAt: 2, expired: true } }) as const;
  const waiting = { ...row(), id: 'two', state: 'waiting', group: 'needs-input', cache: undefined } as const;
  const run = async () => {
    const dismissed = new Dismissed(web);
    await dismissed.load();
    const app = await serve({ web, port: 0, sample: false, repos: async () => sampleRepos, dismissed,
      snapshot: async () => ({ repos: sampleSnapshot(Date.now()).map(repo => ({ ...repo, prs: [], issues: [], batch: undefined })), sessions: [row(), waiting] }) });
    t.after(app.close);
    const headers = { 'X-Dashboard-Token': app.token, 'Content-Type': 'application/json' };
    const address = `http://127.0.0.1:${app.port}/api/`;
    return {
      close: app.close,
      shown: async () => (await (await fetch(address + 'state', { headers })).json() as State).inbox.map(item => item.id).filter(id => id.startsWith('agent-')),
      dismiss: async (id: unknown, more = {}) => (await fetch(address + 'inbox-dismiss', { method: 'POST', headers: { ...headers, ...more }, body: JSON.stringify({ id }) })).status,
    };
  };
  const [cache, asks] = ['agent-cache:claude:one:1', 'agent-waiting:claude:two'];
  const first = await run();
  assert.deepEqual((await first.shown()).sort(), [cache, asks]);
  assert.equal(await first.dismiss(cache, { 'X-Dashboard-Token': '' }), 403);
  assert.equal(await first.dismiss(1), 400);
  // Anything else still needs the owner.
  assert.equal(await first.dismiss(asks), 409);
  assert.equal(await first.dismiss('agent-cache:claude:one:0'), 409);
  assert.equal(await first.dismiss(cache), 200);
  assert.deepEqual(await first.shown(), [asks]);
  await first.close();

  const second = await run();
  assert.deepEqual(await second.shown(), [asks]);
  await second.close();
  idleSince = 9;
  assert.deepEqual((await (await run()).shown()).sort(), ['agent-cache:claude:one:9', asks]);
});

test('cleared sessions stay away, also after a restart, until something happens in them', async t => {
  const web = await fixture();
  let at = 1;
  const row = (id: string, more = {}) => ({ host: 'claude', id, state: 'ended', group: 'completed', last: 'ended', at: 1, repo: 'garden', limited: false, ...more });
  const run = async () => {
    const dismissed = new Dismissed(web);
    await dismissed.load();
    const app = await serve({ web, port: 0, sample: false, repos: async () => sampleRepos, dismissed,
      snapshot: async () => ({ repos: sampleSnapshot(Date.now()), sessions: [row('one', { at }), row('two'), row('open', { replies: true, unfinished: true }),
        row('held', { terminal: true }), row('busy', { state: 'working', group: 'working' })] as never }) });
    t.after(app.close);
    const headers = { 'X-Dashboard-Token': app.token, 'Content-Type': 'application/json' };
    const address = `http://127.0.0.1:${app.port}/api/`;
    return {
      close: app.close,
      shown: async () => (await (await fetch(address + 'state', { headers })).json() as State).sessions!.map(item => item.id),
      clear: async (sessions: unknown, more = {}) => {
        const response = await fetch(address + 'sessions-clear', { method: 'POST', headers: { ...headers, ...more }, body: JSON.stringify({ sessions }) });
        return [response.status, (await response.json().catch(() => undefined) as { message: string } | undefined)?.message];
      },
    };
  };
  const ids = (...names: string[]) => names.map(id => ({ host: 'claude', id }));
  const first = await run();
  assert.deepEqual(await first.shown(), ['one', 'two', 'open', 'held', 'busy']);
  assert.equal((await first.clear(ids('one'), { 'X-Dashboard-Token': '' }))[0], 403);
  for (const wrong of [undefined, [], [null], [{ host: 'other', id: 'one' }], [{ host: 'claude' }]]) assert.equal((await first.clear(wrong))[0], 400);
  // These run, can go on with their open issue or are in a terminal.
  assert.deepEqual(await first.clear(ids('open', 'held', 'busy', 'unknown')), [409, 'Those sessions are gone already']);
  assert.deepEqual(await first.clear(ids('one', 'two', 'busy')), [200, 'Cleared 2 ended sessions']);
  assert.deepEqual(await first.shown(), ['open', 'held', 'busy']);
  assert.equal((await first.clear(ids('one')))[0], 409);
  await first.close();

  const second = await run();
  assert.deepEqual(await second.shown(), ['open', 'held', 'busy']);
  await second.close();
  at = Date.now() + 1;
  assert.deepEqual(await (await run()).shown(), ['one', 'open', 'held', 'busy']);
});

test('a Claude request is dismissed without the agent, and only one that is asked', async t => {
  const web = await fixture();
  const dismissed = new Dismissed(web);
  const sessions = [{ host: 'claude', id: 'one', state: 'finished', group: 'needs-input', phase: 'blocked', last: 'finished', at: 1, repo: 'garden', limited: false, actions: ['dismiss'] }];
  let acted = 0;
  const app = await serve({ web, port: 0, sample: false, repos: async () => sampleRepos, dismissed,
    agents: { ...sampleAgents, act: async () => { acted += 1; return { status: 200, body: { message: '' } }; } },
    snapshot: async () => ({ repos: sampleSnapshot(Date.now()), sessions: sessions as never }) });
  t.after(app.close);
  const post = async (id: string, at: unknown = 1, action = 'dismiss') => (await fetch(`http://127.0.0.1:${app.port}/api/agent`, { method: 'POST',
    headers: { 'X-Dashboard-Token': app.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ host: 'claude', id, action, at }) })).status;
  assert.equal(await post('two'), 409);
  assert.equal(await post('one', 'x'), 400);
  // The page shows an older request than the server has.
  assert.equal(await post('one', 0), 409);
  assert.equal(await post('one', 1, 'hide'), 409);
  assert.equal(await post('one'), 200);
  assert.equal(dismissed.since(requestItem('one'), 1), true);
  sessions[0].actions = ['hide'];
  const again = await serve({ web, port: 0, sample: false, repos: async () => sampleRepos, dismissed,
    snapshot: async () => ({ repos: sampleSnapshot(Date.now()), sessions: sessions as never }) });
  t.after(again.close);
  const hide = await fetch(`http://127.0.0.1:${again.port}/api/agent`, { method: 'POST',
    headers: { 'X-Dashboard-Token': again.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ host: 'claude', id: 'one', action: 'hide', at: 1 }) });
  assert.equal(hide.status, 200);
  assert.equal(dismissed.since(hiddenItem({ host: 'claude', id: 'one' }), 1), true);
  assert.equal(acted, 0);
});

test('a hidden agent is off the page, and Start asks before it adds another one', async t => {
  const web = await fixture();
  const sessions = [{ host: 'claude', id: 'one', state: 'working', group: 'working', last: 'working', at: 1, repo: 'garden', issue: 4, limited: false, actions: ['stop', 'hide'], hidden: true },
    { host: 'codex', id: 'two', state: 'finished', group: 'review', last: 'finished', at: 5, repo: 'garden', limited: true, actions: ['dismiss'] }];
  let started = 0, acted = 0;
  const app = await serve({ web, port: 0, sample: false, repos: async () => sampleRepos, dismissed: new Dismissed(web),
    agents: { ...sampleAgents, start: async () => { started += 1; return { status: 200, body: { message: 'Started' } }; },
      act: async () => { acted += 1; return { status: 200, body: { message: '' } }; } },
    snapshot: async () => ({ repos: sampleSnapshot(Date.now()), sessions: sessions as never }) });
  t.after(app.close);
  const headers = { 'X-Dashboard-Token': app.token, 'Content-Type': 'application/json' };
  const address = `http://127.0.0.1:${app.port}/api/`;
  const post = async (path: string, body: object) => {
    const response = await fetch(address + path, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => undefined) };
  };
  const state = await (await fetch(address + 'state', { headers })).json() as State;
  assert.deepEqual(state.sessions!.map(session => session.id), ['two']);
  const issue = sampleSnapshot(Date.now()).find(repo => repo.folder === 'garden')!.issues![0].number;
  sessions[0].issue = issue;
  const request = { folder: 'garden', number: issue, action: 'resume', host: 'claude' };
  await app.scan();
  assert.deepEqual(await post('start', request), { status: 409, body: { message: `A dismissed agent may still work on #${issue}`, dismissed: true } });
  assert.equal(started, 0);
  assert.equal((await post('start', { ...request, dismissed: true })).status, 200);
  assert.equal(started, 1);
  // A Codex dismissal of an older page does nothing.
  assert.equal((await post('agent', { host: 'codex', id: 'two', action: 'dismiss', at: 4 })).status, 409);
  assert.equal(acted, 0);
});

test('dismissals are dropped after a month, and a broken file only shows the items again', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dismissed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = 0;
  const items = new Dismissed(directory, () => now);
  await items.load();
  await Promise.all([items.add('a'), items.add('b')]);
  assert.deepEqual([items.has('a'), items.has('b')], [true, true]);
  now = 31 * 86_400_000;
  await items.add('c');
  assert.deepEqual([items.has('a'), items.has('c')], [false, true]);
  await writeFile(join(directory, 'dismissed', 'inbox.json'), '{');
  t.mock.method(console, 'error', () => {});
  const next = new Dismissed(directory);
  await next.load();
  assert.equal(next.has('c'), false);
});
