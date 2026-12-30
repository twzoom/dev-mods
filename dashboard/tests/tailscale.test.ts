import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { liveSystem, type System } from '../server/agents.ts';
import { alive, identify } from '../server/lock.ts';
import { endLeftover, findTailscale, Tailscale } from '../server/tailscale.ts';

const script = fileURLToPath(new URL('./fixtures/tailscale.mjs', import.meta.url));
const NAME = 'desk.tail1234.ts.net';

async function setup(t: TestContext, state: object = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tailscale-'));
  await writeFile(join(directory, 'state.json'), JSON.stringify(state));
  const tunnel = new Tailscale({ directory, system: liveSystem(), find: () => ({ command: [process.execPath, script, directory] }), patience: 30_000, every: 50 });
  t.after(async () => { await tunnel.close(); await rm(directory, { recursive: true, force: true, maxRetries: 5 }); });
  const record = join(directory, 'remote', 'route.json');
  return { directory, tunnel, record, links: [] as string[],
    set: (next: object) => writeFile(join(directory, 'state.json'), JSON.stringify(next)),
    calls: async () => (await readFile(join(directory, 'calls.txt'), 'utf8')).trim().split('\n'),
    route: async () => JSON.parse(await readFile(record, 'utf8')) as { pid: number; started: string; port: number } };
}

async function gone(pid: number) {
  for (let tries = 0; alive(pid) && tries < 100; tries++) await setTimeout(20);
  return !alive(pid);
}

test('the route is up while its process runs, and closing ends it', async t => {
  const { tunnel, route, record, calls } = await setup(t);
  assert.equal(await tunnel.name(), NAME);
  const { ended } = await tunnel.open(4999, NAME, () => assert.fail('no consent is needed'));
  const { pid, started, port } = await route();
  assert.ok(alive(pid));
  assert.equal(port, 4999);
  assert.equal(started, await identify(pid));
  await tunnel.close();
  await ended;
  assert.ok(await gone(pid));
  assert.equal(existsSync(record), false);
  // `serve` and the first `serve status` are two processes, so either one can record its call first.
  assert.deepEqual([...new Set(await calls())].sort(), ['serve --https=443 http://127.0.0.1:4999', 'serve status --json', 'status --json --peers=false']);
});

test('one line per problem', async t => {
  const missing = new Tailscale({ directory: tmpdir(), system: liveSystem(), find: () => undefined });
  await assert.rejects(missing.name(), { message: 'Tailscale was not found. Install it on this machine and sign in.' });
  const { tunnel, set } = await setup(t);
  for (const [state, line] of [
    [{ down: true }, /is not running/], [{ backend: 'NeedsLogin' }, /not signed in/], [{ backend: 'Stopped' }, /turned off/],
    [{ backend: 'NeedsMachineAuth' }, /not ready on this machine \(NeedsMachineAuth\)/], [{ dns: '' }, /no MagicDNS name/], [{ magic: false }, /no MagicDNS name/],
  ] as const) {
    await set(state);
    await assert.rejects(tunnel.name(), error => line.test((error as Error).message) && !(error as Error).message.includes('\n'), JSON.stringify(state));
  }
  await set({ denied: true });
  await assert.rejects(tunnel.open(4999, NAME, () => {}), { message: 'tailscale serve ended: Access denied: serve config denied' });
});

test('a route that does not come up in time is ended', async t => {
  const { directory, record } = await setup(t, { silent: true });
  const tunnel = new Tailscale({ directory, system: liveSystem(), find: () => ({ command: [process.execPath, script, directory] }), patience: 100, every: 20 });
  await assert.rejects(tunnel.open(4999, NAME, () => {}), /did not come up in time/);
  assert.equal(existsSync(record), false);
});

test('the owner\'s serve configuration is left alone', async t => {
  const config = { TCP: { 443: { HTTPS: true } }, Web: { [`${NAME}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } };
  const { tunnel, calls, record } = await setup(t, { config });
  await assert.rejects(tunnel.open(4999, NAME, () => {}), /already uses port 443/);
  await tunnel.close();
  assert.equal(existsSync(record), false);
  for (const call of await calls()) assert.ok(['serve --https=443 http://127.0.0.1:4999', 'serve status --json'].includes(call), call);
});

test('Funnel on the port is refused', async t => {
  const { tunnel, record } = await setup(t, { funnel: true });
  await assert.rejects(tunnel.open(4999, NAME, () => {}), /Funnel is on/);
  assert.equal(existsSync(record), false);
});

test('the link for HTTPS is shown, and the route follows the permission', async t => {
  const { tunnel, directory } = await setup(t, { consent: true });
  const links: string[] = [];
  const opening = tunnel.open(4999, NAME, link => { links.push(link); });
  for (let tries = 0; !links.length && tries < 250; tries++) await setTimeout(20);
  assert.deepEqual(links, ['https://login.tailscale.com/f/serve?node=n1']);
  await writeFile(join(directory, 'allowed'), '');
  await opening;
});

test('the link is kept when the CLI prints it and ends', async t => {
  const { tunnel } = await setup(t, { consent: 'exits' });
  await assert.rejects(tunnel.open(4999, NAME, () => {}), { message: /permission for HTTPS/, consent: 'https://login.tailscale.com/f/serve?node=n1' });
});

test('nothing is sent to the number of a child that ended by itself', async t => {
  const { tunnel, set, directory } = await setup(t, { config: { TCP: { 443: { HTTPS: true } } } });
  const kill = t.mock.method(process, 'kill');
  await assert.rejects(tunnel.open(4999, NAME, () => {}), /already uses port 443/);
  await tunnel.close();
  await set({});
  const { ended } = await tunnel.open(4999, NAME, () => {});
  await writeFile(join(directory, 'end'), '');
  await ended;
  await tunnel.close();
  assert.deepEqual(kill.mock.calls.filter(call => call.arguments[1] !== 0), []);
});

test('a child without a readable start time is ended', async t => {
  const { directory, record } = await setup(t);
  let pid = 0;
  const tunnel = new Tailscale({ directory, system: liveSystem(), find: () => ({ command: [process.execPath, script, directory] }),
    identify: async found => { pid = found; assert.equal(JSON.parse(await readFile(record, 'utf8')).pid, found); return undefined; } });
  await assert.rejects(tunnel.open(4999, NAME, () => {}), /start time/);
  assert.ok(await gone(pid));
  assert.equal(existsSync(record), false);
});

test('a child that ends before its start time is read says why it ended', async t => {
  const { directory, record } = await setup(t, { config: { TCP: { 443: { HTTPS: true } } } });
  // The lookup finds nothing just as the child ends, which may not be reported here yet.
  const tunnel = new Tailscale({ directory, system: liveSystem(), find: () => ({ command: [process.execPath, script, directory] }),
    identify: async () => {
      while (!existsSync(join(directory, 'calls.txt'))) await setTimeout(5);
      return undefined;
    } });
  await assert.rejects(tunnel.open(4999, NAME, () => {}), /already uses port 443/);
  assert.equal(existsSync(record), false);
});

test('a route that ends by itself says so', async t => {
  const { tunnel, record, directory } = await setup(t);
  const { ended } = await tunnel.open(4999, NAME, () => {});
  await writeFile(join(directory, 'end'), '');
  await ended;
  assert.equal(existsSync(record), false);
});

test('closing during the start leaves nothing behind', async t => {
  const { tunnel, record, directory } = await setup(t);
  const opening = tunnel.open(4999, NAME, () => {});
  await tunnel.close();
  await assert.rejects(opening, /stopped/);
  assert.equal(existsSync(join(directory, 'calls.txt')), false);
  await endLeftover(directory);
  assert.equal(existsSync(record), false);
});

test('a route left by a crash is ended, and no other process', async t => {
  const { directory, record } = await setup(t);
  const start = () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
    t.after(() => { child.kill(); });
    return child.pid!;
  };
  const leave = (value: unknown) => writeFile(record, typeof value === 'string' ? value : JSON.stringify(value));
  await mkdir(join(directory, 'remote'));
  await endLeftover(directory);
  const [left, other] = [start(), start()];
  await leave({ v: 1, port: 1, pid: other, started: 'another time' });
  await endLeftover(directory);
  assert.ok(alive(other));
  assert.equal(existsSync(record), false);
  for (const bad of ['{', 'null', { v: 1, port: 1 }, { v: 1, port: 1, pid: -1, started: 'x' }, { v: 1, port: 1, pid: 0, started: 'x' }]) {
    await leave(bad);
    await endLeftover(directory);
    assert.equal(existsSync(record), false);
  }
  // Who can't be told apart is left alone and named, and stays on record.
  const said: string[] = [];
  const say = (line: string) => { said.push(line); };
  await leave({ v: 1, port: 1, pid: left });
  await endLeftover(directory, say);
  await leave({ v: 1, port: 1, pid: left, started: 'x' });
  await endLeftover(directory, say, async () => undefined);
  assert.equal(said.length, 2);
  for (const line of said) assert.ok(line.includes(`process ${left}.`));
  assert.ok(alive(left) && existsSync(record));
  await leave({ v: 1, port: 1, pid: left, started: await identify(left) });
  await endLeftover(directory);
  assert.ok(await gone(left));
  assert.ok(alive(other));
});

test('a new route waits while an earlier one can\'t be told apart', async t => {
  const { directory, record } = await setup(t);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
  t.after(() => { child.kill(); });
  let unreadable = true;
  const tunnel = new Tailscale({ directory, system: liveSystem(), find: () => ({ command: [process.execPath, script, directory] }), patience: 30_000, every: 50,
    identify: async pid => unreadable ? undefined : identify(pid) });
  t.after(() => tunnel.close());
  await mkdir(join(directory, 'remote'));
  const left = JSON.stringify({ v: 1, port: 1, pid: child.pid, started: await identify(child.pid!) });
  await writeFile(record, left);
  await assert.rejects(tunnel.open(4999, NAME, () => {}), error => (error as Error).message.includes(`process ${child.pid}.`));
  assert.ok(alive(child.pid!));
  assert.equal(await readFile(record, 'utf8'), left);
  unreadable = false;
  await tunnel.open(4999, NAME, () => {});
  assert.ok(await gone(child.pid!));
});

test('the CLI is found on both systems', () => {
  const system = (platform: string, files: string[], env: Record<string, string> = {}): System =>
    ({ platform, env, exists: path => files.includes(path), realpath: path => path });
  const installed = 'C:\\Program Files\\Tailscale\\tailscale.exe';
  assert.deepEqual(findTailscale(system('win32', [installed, 'C:\\shims\\tailscale.exe'], { PATH: 'C:\\shims', ProgramFiles: 'C:\\Program Files' })), { command: [installed] });
  assert.equal(findTailscale(system('win32', ['C:\\shims\\tailscale.cmd'], { PATH: 'C:\\shims' })), undefined);
  const app = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  assert.deepEqual(findTailscale(system('darwin', [app], { PATH: '/usr/bin' })), { command: [app], env: { TAILSCALE_BE_CLI: '1' } });
  assert.deepEqual(findTailscale(system('darwin', ['/opt/homebrew/bin/tailscale', app], { PATH: '/opt/homebrew/bin' })), { command: ['/opt/homebrew/bin/tailscale'] });
  assert.equal(findTailscale(system('darwin', [], { PATH: '/usr/bin' })), undefined);
});
