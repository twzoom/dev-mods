import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { Devices } from '../server/devices.ts';
import { serve, type State } from '../server/http.ts';
import { Problem, Remote, type Tunnel } from '../server/remote.ts';
import { sampleRepos } from '../server/sample.ts';

const NAME = 'desk.tail1234.ts.net';
type Reply = { status: number; headers: IncomingHttpHeaders; text: string };

/** Removed after every test has closed what uses them: a second instance can share a folder. */
const folders: string[] = [];
after(async () => {
  for (const path of folders) await rm(path, { recursive: true, force: true, maxRetries: 3 });
});

/** Sends exactly these headers, a forged Host too. */
function send(port: number, path: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: object } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const sent = request({ host: '127.0.0.1', port, path, method, agent: false,
      headers: { Host: NAME, ...body && { 'Content-Type': 'application/json' }, ...headers } }, response => {
      let text = '';
      response.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => resolve({ status: response.statusCode!, headers: response.headers, text }));
      response.on('error', reject);
    });
    sent.on('error', reject);
    sent.end(body && JSON.stringify(body));
  });
}

/** An event stream, with the states it got and whether it ended. */
function stream(port: number, headers: Record<string, string>) {
  const seen = { states: 0, over: false, last: undefined as State | undefined };
  const sent = request({ host: '127.0.0.1', port, path: '/api/events', agent: false, headers: { Host: NAME, ...headers } }, response => {
    let text = '';
    response.setEncoding('utf8').on('data', chunk => {
      text += chunk;
      for (let end = text.indexOf('\n\n'); end >= 0; end = text.indexOf('\n\n')) {
        seen.states++;
        seen.last = JSON.parse(text.slice(6, end));
        text = text.slice(end + 2);
      }
    }).on('error', () => {}).on('close', () => { seen.over = true; });
  });
  sent.on('error', () => { seen.over = true; });
  sent.end();
  return { ...seen, get seen() { return seen; }, stop: () => sent.destroy() };
}

async function soon(check: () => unknown, what: string) {
  for (let tries = 0; tries < 200; tries++) { if (check()) return; await setTimeout(10); }
  assert.fail(what);
}

/** A tunnel that comes up at once. */
function tunnelOf(name: string | (() => Promise<string>) = NAME) {
  const tunnel = { port: 0, opened: 0, end: () => {}, consent: undefined as string | undefined, refuse: undefined as Error | undefined };
  const real: Tunnel = {
    name: typeof name === 'string' ? async () => name : name,
    open: async port => {
      if (tunnel.refuse) throw tunnel.refuse;
      tunnel.port = port;
      tunnel.opened++;
      return { ended: new Promise<void>(done => { tunnel.end = done; }) };
    },
    close: async () => tunnel.end(),
  };
  return { tunnel, real };
}

async function setup(t: TestContext, { directory, start = true, tunnel = tunnelOf(), snapshot, check }: {
  directory?: string; start?: boolean; check?: number; tunnel?: ReturnType<typeof tunnelOf>; snapshot?: Parameters<typeof serve>[0]['snapshot'];
} = {}) {
  const path = directory ?? await mkdtemp(join(tmpdir(), 'remote-'));
  if (!directory) folders.push(path);
  await writeFile(join(path, 'index.html'), 'the dashboard', 'utf8');
  const clock = { now: Date.now() };
  const lines: string[] = [];
  const devices = new Devices(path, () => clock.now);
  await devices.load();
  const remote = new Remote({ devices, tunnel: tunnel.real, say: line => lines.push(line), now: () => clock.now, again: { soon: 10, later: 20, check } });
  const app = await serve({ web: path, port: 0, sample: false, repos: async () => sampleRepos, scanInterval: 60_000, remote, snapshot });
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; await remote.close(); await app.close(); };
  t.after(stop);
  if (start) { remote.start(); await soon(() => remote.state().mode === 'on', 'remote mode came on'); }
  const token = { 'X-Dashboard-Token': app.token };
  const local = (url: string, options: Parameters<typeof send>[2] = {}) =>
    send(app.port, url, { ...options, headers: { Host: `127.0.0.1:${app.port}`, ...token, ...options.headers } });
  const code = async () => JSON.parse((await local('/api/pairing', { method: 'POST', body: {} })).text) as { code: string; link: string; expires: number };
  const pair = async (given: string, name = 'iPhone') => send(tunnel.tunnel.port, '/api/pair', { method: 'POST', body: { code: given, name } });
  const paired = async (name?: string) => {
    const reply = await pair((await code()).code, name);
    assert.equal(reply.status, 204);
    return { Cookie: reply.headers['set-cookie']![0].split(';')[0] };
  };
  return { path, app, remote, devices, clock, lines, tunnel: tunnel.tunnel, token, local, code, pair, paired, stop, state: async () => JSON.parse((await local('/api/state')).text) as State };
}

test('remote mode is off by default: no second listener and no route', async t => {
  const { state, tunnel, remote, local } = await setup(t, { start: false });
  assert.deepEqual((await state()).remote, { mode: 'off', devices: [] });
  assert.equal(tunnel.opened, 0);
  assert.equal(remote.state().address, undefined);
  assert.equal((await local('/api/pairing', { method: 'POST', body: {} })).status, 409);
});

test('both listeners are on loopback', async t => {
  const { app, tunnel } = await setup(t);
  assert.notEqual(app.port, tunnel.port);
  // A listener on every interface would leave no room for one on another loopback address.
  if (process.platform !== 'win32') return;
  for (const port of [app.port, tunnel.port]) {
    await assert.rejects(new Promise((done, fail) => { connect(port, '127.0.0.2').on('connect', done).on('error', fail); }));
    await new Promise<void>((done, fail) => { const other = createServer().on('error', fail).listen(port, '127.0.0.2', () => other.close(() => done())); });
  }
});

test('the local listener refuses proxied requests', async t => {
  const { local, app } = await setup(t);
  assert.equal((await local('/api/state')).status, 200);
  for (const header of ['X-Forwarded-For', 'X-Forwarded-Host', 'X-Forwarded-Proto', 'Forwarded', 'Tailscale-User-Login', 'Tailscale-Funnel-Request']) {
    for (const path of ['/', '/api/state', `/api/instance?challenge=${'a'.repeat(64)}`]) {
      assert.equal((await local(path, { headers: { [header]: 'x' } })).status, 403, `${header} ${path}`);
    }
  }
  assert.equal((await local('/api/session')).status, 404, 'the token is never handed out here');
  assert.equal((await send(app.port, '/')).status, 403, 'the MagicDNS name is for the other listener');
});

test('the remote listener takes only the MagicDNS name', async t => {
  const { app, tunnel, paired, token } = await setup(t);
  const cookie = await paired();
  for (const Host of [`127.0.0.1:${app.port}`, `127.0.0.1:${tunnel.port}`, `localhost:${tunnel.port}`, 'other.tail1234.ts.net', `${NAME}.example.org`, `${NAME}:8443`]) {
    for (const path of ['/pair', '/', '/api/state']) assert.equal((await send(tunnel.port, path, { headers: { ...cookie, ...token, Host } })).status, 403, Host);
  }
  const bare = await new Promise<string>((done, fail) => {
    const socket = connect(tunnel.port, '127.0.0.1', () => socket.write('GET /pair HTTP/1.0\r\n\r\n'));
    socket.once('data', data => { done(String(data)); socket.destroy(); }).on('error', fail);
  });
  assert.match(bare, /^HTTP\/1\.1 403/);
  assert.equal((await send(tunnel.port, '/pair', { headers: { 'Tailscale-Funnel-Request': '?1' } })).status, 403);
  for (const Host of [NAME, NAME.toUpperCase(), `${NAME}:443`]) assert.equal((await send(tunnel.port, '/pair', { headers: { Host } })).status, 200, Host);
});

test('an unpaired browser gets only the pairing page', async t => {
  const { tunnel, token, path } = await setup(t);
  for (const headers of [{}, token, { ...token, Cookie: `__Host-dev-mods-device=${'a'.repeat(64)}` }]) {
    for (const path of ['/', '/index.html', '/repos', '/assets/index.js']) {
      const reply = await send(tunnel.port, path, { headers });
      assert.equal(reply.status, 403);
      assert.match(reply.text, /<h1>Pair this phone/);
      assert.doesNotMatch(reply.text, /the dashboard</);
    }
    for (const path of ['/api/state', '/api/events', '/api/session', '/api/transcript?host=claude&id=a&count=5', '/api/instance?challenge=' + 'a'.repeat(64)]) {
      assert.deepEqual(await send(tunnel.port, path, { headers }).then(({ status, text }) => [status, text]), [403, ''], path);
    }
    for (const path of ['/api/merge', '/api/pairing', '/api/remote', '/api/device-remove', '/pair', '/']) {
      assert.equal((await send(tunnel.port, path, { method: 'POST', headers, body: { on: true } })).status, 403, path);
    }
  }
  // A browser reads the home-screen shortcut's files without its cookies. Nothing beside them opens.
  await writeFile(join(path, 'manifest.webmanifest'), '{"name":"x"}');
  await writeFile(join(path, 'icon-192.png'), 'picture');
  const manifest = await send(tunnel.port, '/manifest.webmanifest');
  assert.deepEqual([manifest.status, manifest.headers['content-type'], manifest.text], [200, 'application/manifest+json', '{"name":"x"}']);
  assert.deepEqual(await send(tunnel.port, '/icon-192.png').then(({ status, headers }) => [status, headers['content-type']]), [200, 'image/png']);
  for (const other of ['/icon.svg', '/icon-192.png/', '/manifest.webmanifest/../index.html']) assert.equal((await send(tunnel.port, other)).status, 403, other);
  assert.equal((await send(tunnel.port, '/manifest.webmanifest', { method: 'POST' })).status, 403);
  assert.equal((await send(tunnel.port, '/manifest.webmanifest', { headers: { Host: 'other.example' } })).status, 403);
  const page = await send(tunnel.port, '/pair');
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-security-policy']), /^default-src 'none'; script-src 'sha256-/);
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal(page.headers['set-cookie'], undefined);
});

test('pairing codes', async t => {
  const { code, pair, clock, tunnel, state, devices } = await setup(t);
  assert.equal((await pair('ABCD-EFGH')).status, 403, 'without an open code');
  const first = await code();
  assert.match(first.code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(first.link, `https://${NAME}/pair#${first.code}`);
  assert.equal(first.expires, clock.now + 600_000);
  for (let i = 0; i < 3; i++) await send(tunnel.port, '/pair');
  assert.deepEqual((await state()).remote?.pairing, { expires: first.expires });

  // What is wrong with the request itself uses nothing up.
  assert.equal((await pair(first.code, '')).status, 400);
  const both = await Promise.all([pair(first.code.toLowerCase().replace('-', ' ')), pair(first.code)]);
  assert.deepEqual(both.map(reply => reply.status).sort(), [204, 403]);
  assert.equal(devices.all().length, 1);
  assert.equal((await state()).remote?.pairing, undefined);

  const older = await code();
  const newer = await code();
  assert.equal((await pair(older.code)).status, 403);
  clock.now += 600_000;
  assert.equal((await pair(newer.code)).status, 403, 'expired');

  const guessed = await code();
  for (let i = 0; i < 9; i++) assert.equal((await pair('0000-000')).status, 403);
  assert.ok((await state()).remote?.pairing);
  assert.equal((await pair('0000-000')).status, 403);
  assert.equal((await state()).remote?.pairing, undefined);
  assert.equal((await pair(guessed.code)).status, 403, 'void after ten wrong ones');
  assert.equal(devices.all().length, 1);
});

test('pairing stores only a hash, and leaves no trace', async t => {
  const written: string[] = [];
  for (const name of ['log', 'error'] as const) t.mock.method(console, name, (...parts: unknown[]) => { written.push(parts.join(' ')); });
  const { code, pair, path, state, lines, app } = await setup(t);
  const { code: text, link } = await code();
  const during = JSON.stringify(await state());
  const reply = await pair(text);
  const [cookie] = reply.headers['set-cookie']!;
  const token = /^__Host-dev-mods-device=([a-f0-9]{64}); Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=34560000$/.exec(cookie)?.[1];
  assert.ok(token, cookie);
  const file = await readFile(join(path, 'devices.json'), 'utf8');
  for (const secret of [text, link, token, app.token]) {
    for (const place of [file, during, JSON.stringify(await state()), ...lines, ...written]) assert.ok(!place.includes(secret));
  }
});

test('a paired phone', async t => {
  const { tunnel, paired, token, app, state } = await setup(t);
  const cookie = await paired('Zoë’s phone');
  assert.equal((await send(tunnel.port, '/', { headers: cookie })).text, 'the dashboard');
  const session = await send(tunnel.port, '/api/session', { headers: { ...cookie, 'Sec-Fetch-Site': 'same-origin' } });
  assert.deepEqual(JSON.parse(session.text), { token: app.token });
  assert.match(session.headers['set-cookie']![0], /Max-Age=34560000$/);
  assert.ok(session.headers['set-cookie']![0].startsWith(cookie.Cookie));
  assert.equal((await send(tunnel.port, '/api/state', { headers: { ...cookie, ...token } })).status, 200);
  for (const headers of [cookie, token]) {
    assert.equal((await send(tunnel.port, '/api/state', { headers })).status, 403);
    assert.equal((await send(tunnel.port, '/api/home-view', { method: 'POST', headers, body: { view: 'solar' } })).status, 403);
  }
  assert.equal((await send(tunnel.port, '/api/home-view', { method: 'POST', headers: { ...cookie, ...token, Origin: `https://${NAME}` }, body: { view: 'solar' } })).status, 204);
  for (const [method, path] of [['POST', '/api/pairing'], ['POST', '/api/remote'], ['GET', `/api/instance?challenge=${'a'.repeat(64)}`]]) {
    assert.equal((await send(tunnel.port, path, { method, headers: { ...cookie, ...token }, ...method === 'POST' && { body: { on: true } } })).status, 403, path);
  }
  // Another machine of the tailnet is the same site, so its pages could send the cookie.
  for (const other of [{ Origin: 'https://other.tail1234.ts.net' }, { Origin: 'null' }, { 'Sec-Fetch-Site': 'same-site' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await send(tunnel.port, '/api/session', { headers: { ...cookie, ...other } as Record<string, string> })).status, 403);
    assert.equal((await send(tunnel.port, '/api/home-view', { method: 'POST', headers: { ...cookie, ...token, ...other } as Record<string, string>, body: { view: 'list' } })).status, 403);
  }
  const events = stream(tunnel.port, { ...cookie, ...token });
  await soon(() => events.seen.states, 'a first state');
  assert.equal((await state()).remote?.devices[0].connected, true);
  assert.equal(events.seen.last?.remote?.devices[0].name, 'Zoë’s phone');
  events.stop();
  let open = true;
  for (let tries = 0; open && tries < 100; tries++) { await setTimeout(10); open = (await state()).remote!.devices[0].connected; }
  assert.equal(open, false);
});

test('removing a device cuts its stream and no other', async t => {
  const { tunnel, paired, token, local, state, path } = await setup(t);
  const [lost, kept] = [{ ...await paired('Lost'), ...token }, { ...await paired('Kept'), ...token }];
  const [cut, open] = [stream(tunnel.port, lost), stream(tunnel.port, kept)];
  await soon(() => cut.seen.states && open.seen.states, 'both streams');
  const id = (await state()).remote!.devices.find(device => device.name === 'Lost')!.id;
  assert.equal((await local('/api/device-remove', { method: 'POST', body: { id: 5 } })).status, 400);
  assert.equal((await local('/api/device-remove', { method: 'POST', body: { id } })).status, 200);
  await soon(() => cut.seen.over, 'the stream ends');
  assert.equal(open.seen.over, false);
  assert.equal((await send(tunnel.port, '/api/state', { headers: lost })).status, 403);
  assert.equal((await send(tunnel.port, '/api/state', { headers: kept })).status, 200);
  assert.doesNotMatch(await readFile(join(path, 'devices.json'), 'utf8'), /Lost/);
  // A phone can remove itself, and gets the answer.
  const own = (await state()).remote!.devices[0].id;
  assert.equal((await send(tunnel.port, '/api/device-remove', { method: 'POST', headers: kept, body: { id: own } })).status, 200);
  await soon(() => open.seen.over, 'its stream ends too');
  assert.equal((await send(tunnel.port, '/api/state', { headers: kept })).status, 403);
});

test('a phone stays paired over a restart, with a new write token', async t => {
  const first = await setup(t);
  const cookie = await first.paired();
  await first.stop();
  const { tunnel, token, app } = await setup(t, { directory: first.path });
  assert.notEqual(app.token, first.app.token);
  assert.equal((await send(tunnel.port, '/api/state', { headers: { ...cookie, ...first.token } })).status, 403);
  assert.deepEqual(JSON.parse((await send(tunnel.port, '/api/session', { headers: cookie })).text), { token: app.token });
  assert.equal((await send(tunnel.port, '/api/state', { headers: { ...cookie, ...token } })).status, 200);
});

test('an unreadable devices.json lets no phone in until it is moved away', async t => {
  const first = await setup(t);
  const cookie = await first.paired();
  await first.stop();
  const file = join(first.path, 'devices.json');
  await writeFile(file, '{"v":2,"devices":[]}', 'utf8');
  const { tunnel, state, local, code, pair } = await setup(t, { directory: first.path });
  assert.equal((await send(tunnel.port, '/api/session', { headers: cookie })).status, 403);
  assert.match((await state()).remote?.devicesError ?? '', /can't be read/);
  assert.equal((await local('/api/pairing', { method: 'POST', body: {} })).status, 409);
  assert.equal(await readFile(file, 'utf8'), '{"v":2,"devices":[]}');
  await rm(file);
  assert.equal((await pair((await code()).code)).status, 204);
});

test('a stalled client is not buffered', async t => {
  const big = 'x'.repeat(4 * 1024 * 1024);
  let version = 0;
  const { tunnel, paired, token, remote, app } = await setup(t, {
    snapshot: async repos => ({ repos: [{ ...repos[0], big, version: ++version } as never] }) });
  const cookie = await paired();
  const socket = connect(tunnel.port, '127.0.0.1');
  t.after(() => { socket.destroy(); });
  socket.write(`GET /api/events HTTP/1.1\r\nHost: ${NAME}\r\nCookie: ${cookie.Cookie}\r\nX-Dashboard-Token: ${token['X-Dashboard-Token']}\r\n\r\n`);
  await soon(() => app.subscribers === 1, 'the stream is open');
  const before = process.memoryUsage().external + process.memoryUsage().arrayBuffers;
  const { changed } = remote as unknown as { changed: () => void };
  for (let i = 0; i < 40; i++) { changed(); await setTimeout(1); }
  assert.ok(process.memoryUsage().external + process.memoryUsage().arrayBuffers - before < 40 * 1024 * 1024);
  let bytes = 0;
  socket.on('data', chunk => { bytes += chunk.length; });
  await soon(() => bytes > 2 * big.length, 'the newest state follows');
  await setTimeout(100);
  assert.ok(bytes < 12 * big.length, `${bytes} bytes`);
});

test('a problem is said once, and remote mode comes back by itself', async t => {
  const tunnel = tunnelOf();
  tunnel.tunnel.refuse = new Problem('Tailscale is turned off.');
  const { remote, lines, local, tunnel: up, state } = await setup(t, { start: false, tunnel });
  const asked = await local('/api/remote', { method: 'POST', body: { on: true } });
  assert.deepEqual([asked.status, JSON.parse(asked.text)], [200, { message: 'Phone access is not on. Tailscale is turned off.' }]);
  await setTimeout(100);
  assert.deepEqual(lines, ['Phone access is not on. Tailscale is turned off.']);
  assert.equal((await state()).remote?.problem, 'Tailscale is turned off.');
  up.refuse = undefined;
  await soon(() => remote.state().mode === 'on', 'it comes on');
  const again = await local('/api/remote', { method: 'POST', body: { on: true } });
  assert.match(again.text, /Phone access is on at https:\/\/desk\.tail1234\.ts\.net\//);
  const { port } = up;
  up.end();
  await soon(() => up.opened === 2 && remote.state().mode === 'on', 'a route that ended is opened again');
  await assert.rejects(send(port, '/pair'), 'the listener before it is closed');
  assert.equal((await local('/api/remote', { method: 'POST', body: { on: false } })).status, 400);
});

test('one who turns it on while a try fails does not wait for the pause', async t => {
  const path = await mkdtemp(join(tmpdir(), 'remote-'));
  folders.push(path);
  const devices = new Devices(path);
  let closing = () => {};
  const inClose = new Promise<void>(done => { closing = done; });
  let tries = 0;
  const remote = new Remote({ devices, say: () => {}, again: { soon: 60_000, later: 60_000 }, tunnel: {
    name: async () => { tries++; throw new Problem('Tailscale is turned off.'); }, open: async () => assert.fail('no name'),
    close: async () => { closing(); await setTimeout(50); } } });
  remote.attach(async () => assert.fail('no listener'), () => {});
  remote.start();
  await inClose;
  assert.match(await remote.turnOn(), /turned off/);
  assert.equal(tries, 2);
  await remote.close();
});

test('a sign-out and a new name are noticed while the route is up', async t => {
  let name: string | Error = NAME;
  const { remote, tunnel } = await setup(t, { check: 10, tunnel: tunnelOf(async () => { if (name instanceof Error) throw name; return name; }) });
  name = 'new.tail1234.ts.net';
  await soon(() => remote.state().address === 'https://new.tail1234.ts.net/' && remote.state().mode === 'on', 'the new name');
  assert.equal((await send(tunnel.port, '/pair', { headers: { Host: name } })).status, 200);
  name = new Problem('Tailscale is not signed in on this machine. Sign in.');
  await soon(() => remote.state().problem === (name as Error).message, 'the sign-out');
  await assert.rejects(send(tunnel.port, '/pair'));
});

test('closing takes the route and the listener down', async t => {
  const { tunnel, stop, paired, token } = await setup(t);
  const events = stream(tunnel.port, { ...await paired(), ...token });
  await soon(() => events.seen.states, 'a first state');
  await stop();
  await soon(() => events.seen.over, 'the stream ends');
  await assert.rejects(send(tunnel.port, '/pair'));
});
