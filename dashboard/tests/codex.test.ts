import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { AppServer, CodexError, daemonSocket } from '../server/codex.ts';
import { agentEnv, codexAdapter } from '../server/agents.ts';

/** An app-server that answers every request with its own method name. */
function fake(sent: Record<string, unknown>[], silent = new Set<string>()) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(),
    kill: () => { setImmediate(() => child.emit('exit')); },
  });
  let buffered = '';
  child.stdin.on('data', chunk => {
    buffered += chunk;
    let end: number;
    while ((end = buffered.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
      sent.push(message);
      if (message.id === undefined || !message.method || silent.has(message.method)) continue;
      child.stdout.write(JSON.stringify({ id: message.id, result: message.method }) + '\n');
    }
  });
  return child;
}

test('initializes once, matches responses and delivers notifications', async () => {
  const sent: Record<string, unknown>[] = [];
  let child!: ReturnType<typeof fake>;
  let started = 0;
  const server = new AppServer(() => { started++; return child = fake(sent); });
  const heard: unknown[] = [];
  server.on('account/updated', params => heard.push(params));
  assert.deepEqual(await Promise.all([server.request('one'), server.request('two')]), ['one', 'two']);
  assert.equal(started, 1);
  assert.deepEqual(sent.map(message => message.method), ['initialize', 'initialized', 'one', 'two']);
  child.stdout.write('not json\n{"method":"account/updated","params":1}\n{"id":"x","method":"approve"}\n');
  await new Promise(done => setImmediate(done));
  assert.deepEqual(heard, [1]);
  assert.deepEqual(sent.at(-1), { id: 'x', error: { code: -32601, message: 'Not supported' } });
  await server.close();
});

test('held requests wait for an answer and the others are refused', async () => {
  const sent: Record<string, unknown>[] = [];
  let child!: ReturnType<typeof fake>;
  const server = new AppServer(() => child = fake(sent));
  const heard: unknown[] = [];
  server.hold('approve');
  server.onRequest((...request) => heard.push(request));
  await server.request('one');
  child.stdout.write('{"id":0,"method":"approve","params":{"a":1}}\n{"id":1,"method":"other"}\n');
  await new Promise(done => setImmediate(done));
  assert.deepEqual(heard, [[0, 'approve', { a: 1 }]]);
  assert.deepEqual(sent.slice(3), [{ id: 1, error: { code: -32601, message: 'Not supported' } }]);
  server.respond(0, { decision: 'accept' });
  await new Promise(done => setImmediate(done));
  assert.deepEqual(sent.at(-1), { id: 0, result: { decision: 'accept' } });
  await server.close();
  assert.throws(() => server.respond(0, {}), /stopped/);
});

test('rejects pending requests on exit and starts again', async () => {
  let child!: ReturnType<typeof fake>;
  let started = 0;
  const server = new AppServer(() => { started++; return child = fake([], new Set(['slow'])); });
  await server.request('one');
  const waiting = server.request('slow');
  await new Promise(done => setImmediate(done));
  child.emit('exit');
  await assert.rejects(waiting, /stopped/);
  assert.equal(await server.request('two'), 'two');
  assert.equal(started, 2);
  await server.close();
  await assert.rejects(new AppServer(() => fake([], new Set(['initialize'])), 5).request('one'), /did not answer initialize/);
});

test('tells what Codex refused from a lost connection', async () => {
  let child!: ReturnType<typeof fake>;
  const server = new AppServer(() => child = fake([], new Set(['one', 'two'])));
  await server.request('ready');
  const [refused, lost] = [server.request('one'), server.request('two')].map(asked => asked.catch(error => error));
  await new Promise(done => setImmediate(done));
  child.stdout.write('{"id":3,"error":{"message":"no such thread"}}\n');
  await new Promise(done => setImmediate(done));
  child.emit('exit');
  assert.deepEqual([await refused instanceof CodexError, (await refused).message, await lost instanceof CodexError], [true, 'no such thread', false]);
});

test('the Codex adapter owns one client and closes it before an update', async () => {
  let exited = false;
  const adapter = codexAdapter(() => {
    const child = fake([]);
    child.on('exit', () => { exited = true; });
    return child;
  });
  const found = { path: '/bin/codex', version: '1.0.0', install: 'standalone' as const };
  const context = { run: async () => { assert.ok(exited); return { stdout: '', stderr: '', exitCode: 0 }; },
    system: { platform: 'darwin', env: {}, exists: () => false, realpath: (path: string) => path } };
  assert.equal(adapter.appServer(found), adapter.appServer(found));
  // The fake answers with the method's name, which holds no windows.
  const sent: unknown[] = [];
  const client = adapter.appServer(found);
  const request = client.request.bind(client);
  client.request = (method, params) => { sent.push(method); return request(method, params); };
  assert.deepEqual(await adapter.limits!(found, context), []);
  assert.deepEqual(sent, ['account/rateLimits/read']);
  await adapter.update(found, context);
});

test('holds the requests a person must answer and reports an exit once', async () => {
  const sent: Record<string, unknown>[] = [];
  let child!: ReturnType<typeof fake>;
  const server = new AppServer(() => child = fake(sent));
  let exits = 0;
  server.hold('approve');
  server.onExit(() => exits++);
  await server.request('one');
  child.stdout.write('{"id":7,"method":"approve"}\n{"id":8,"method":"other"}\n');
  await new Promise(done => setImmediate(done));
  assert.deepEqual(sent.filter(message => message.error).map(message => message.id), [8]);
  child.emit('error');
  child.emit('exit');
  assert.equal(exits, 1);
});

test('an agent does not inherit the session the dashboard was started from', () => {
  assert.deepEqual(agentEnv({ PATH: 'p', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's', CODEX_THREAD_ID: 't', GH_REPO: 'r',
    TERM: 'dumb', CODEX_HOME: 'h', CLAUDE_CONFIG_DIR: 'c' }), { PATH: 'p', CODEX_HOME: 'h', CLAUDE_CONFIG_DIR: 'c' });
  assert.equal(agentEnv({ TERM: 'xterm' }).TERM, 'xterm');
});

test('daemon proxy carries WebSocket RPC and closes just the dashboard connection', async t => {
  const proxy = fakeProxy();
  const server = new AppServer(() => daemonSocket(proxy), 2000);
  t.after(() => server.close());
  proxy.stdin.once('data', request => {
    const key = /Sec-WebSocket-Key: (.*)\r/.exec(request.toString())![1];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    proxy.stdout.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    // Small unfragmented server frames for initialize and the request that follows.
    const reply = (id: number) => {
      const message = Buffer.from(JSON.stringify({ id, result: 'joined' }));
      proxy.stdout.write(Buffer.concat([Buffer.from([0x81, message.length]), message]));
    };
    proxy.stdin.once('data', () => {
      reply(1);
      proxy.stdin.once('data', () => reply(2));
    });
  });
  assert.equal(await server.request('thread/loaded/list', {}), 'joined');
  await server.close();
  assert.equal(proxy.killed, true);
});

function fakeProxy() {
  const proxy = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), killed: false,
    kill() {
      if (this.killed) return;
      this.killed = true;
      setImmediate(() => proxy.emit('exit'));
    },
  });
  return proxy as typeof proxy & Parameters<typeof daemonSocket>[0];
}

test('a broken daemon proxy fails promptly before the handshake', async () => {
  const proxy = fakeProxy();
  const opening = daemonSocket(proxy);
  setImmediate(() => proxy.emit('error', new Error('proxy unavailable')));
  await assert.rejects(opening, /local Codex daemon/);
  assert.equal(proxy.killed, true);
});
