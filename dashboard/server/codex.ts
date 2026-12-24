/** The one client for `codex app-server`, over stdio or the local daemon's WebSocket. */
import type { ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

type Daemon = { socket: WebSocket; disconnect: () => void };

/** Node's WebSocket takes a URL, while Codex's control socket (also on Windows) speaks
 * WebSocket through `app-server proxy`'s pipes. Bridge just our own handshake, then stop listening. */
export function daemonSocket(proxy: ChildProcessByStdio<Writable, Readable, null>): Promise<Daemon> {
  return new Promise((resolve, reject) => {
    const path = '/' + randomUUID();
    const server = createServer((_request, response) => response.writeHead(404).end());
    const failed = () => {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      proxy.kill();
      reject(new Error('Could not connect to the local Codex daemon'));
    };
    const timer = setTimeout(failed, 10_000);
    proxy.once('error', failed);
    proxy.once('exit', failed);
    proxy.stdin.on('error', () => {});
    server.on('error', failed);
    server.on('upgrade', (request, socket) => {
      if (!server.listening || request.url !== path || request.headers.origin) return socket.destroy();
      server.close();
      server.closeAllConnections();
      socket.on('error', () => socket.destroy());
      socket.on('close', () => proxy.kill());
      proxy.on('exit', () => socket.destroy());
      proxy.stdin.write('GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${request.headers['sec-websocket-key']}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      socket.pipe(proxy.stdin);
      proxy.stdout.pipe(socket);
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return failed();
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}${path}`);
      socket.addEventListener('error', failed, { once: true });
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        proxy.off('exit', failed);
        socket.removeEventListener('error', failed);
        resolve({ socket, disconnect: () => proxy.kill() });
      }, { once: true });
    });
  });
}

export type Child = {
  stdin: { write(text: string): unknown; end(): unknown; on(event: 'error', listener: () => void): unknown };
  stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown };
  on(event: 'exit' | 'error', listener: () => void): unknown;
  kill(): unknown;
};

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type Connection = { child: Child | Daemon; pending: Map<number, Pending>; ready: Promise<unknown>; exited: Promise<void> };
type Message = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };

/** What Codex itself answered, unlike a timeout or a lost connection. */
export class CodexError extends Error {}

export class AppServer {
  private connection?: Connection;
  private nextId = 1;
  private readonly listeners = new Map<string, ((params: unknown) => void)[]>();
  private readonly held = new Set<string>();
  private readonly exits: (() => void)[] = [];
  private readonly asked: ((id: number | string, method: string, params: unknown) => void)[] = [];
  private readonly spawn: () => Child | Promise<Child | Daemon>;
  private readonly timeout: number;
  private starting?: Promise<Connection>;

  constructor(spawn: () => Child | Promise<Child | Daemon>, timeout = 30_000) { this.spawn = spawn; this.timeout = timeout; }

  on(method: string, listener: (params: unknown) => void) {
    this.listeners.set(method, [...this.listeners.get(method) ?? [], listener]);
  }

  /** Leaves these requests of the server open, as only a person can answer them. */
  hold(...methods: string[]) { for (const method of methods) this.held.add(method); }

  /** Called for each held request. `respond` answers it. */
  onRequest(listener: (id: number | string, method: string, params: unknown) => void) { this.asked.push(listener); }

  /** Answers a held request of the connection that is open now; the caller forgets the requests of one that ended. */
  respond(id: number | string, result: unknown) {
    if (!this.connection) throw new Error('codex app-server stopped');
    this.write(this.connection, { id, result });
  }

  /** Called each time the process ends, for whatever reason. */
  onExit(listener: () => void) { this.exits.push(listener); }

  async request(method: string, params?: unknown): Promise<unknown> {
    const connection = await this.connect();
    await connection.ready;
    return this.send(connection, method, params);
  }

  /** Ends the process and waits for it, so an update can replace the executable. */
  async close() {
    await this.starting?.catch(() => {});
    const connection = this.connection;
    if (!connection) return;
    this.connection = undefined;
    if ('socket' in connection.child) connection.child.disconnect();
    else {
      connection.child.stdin.end();
      connection.child.kill();
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([connection.exited, new Promise<void>(done => { timer = setTimeout(done, 5000); })]);
    clearTimeout(timer);
  }

  private connect(): Promise<Connection> {
    if (this.connection) return Promise.resolve(this.connection);
    this.starting ??= this.open().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async open(): Promise<Connection> {
    const child = await this.spawn();
    let done = () => {};
    const connection: Connection = {
      child, pending: new Map(), ready: Promise.resolve(), exited: new Promise<void>(resolve => { done = resolve; }),
    };
    let ended = false;
    const gone = () => {
      if (ended) return;
      ended = true;
      if (this.connection === connection) this.connection = undefined;
      for (const request of connection.pending.values()) request.reject(new Error('codex app-server stopped'));
      connection.pending.clear();
      for (const listener of this.exits) listener();
      done();
    };
    if ('socket' in child) {
      child.socket.addEventListener('close', gone);
      child.socket.addEventListener('error', gone);
      child.socket.addEventListener('message', event => this.receive(connection, event.data));
    } else {
      child.on('exit', gone);
      child.on('error', gone);
      child.stdin.on('error', () => {});
      const decoder = new StringDecoder();
      let buffered = '';
      child.stdout.on('data', chunk => {
        buffered += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        let end: number;
        while ((end = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, end);
          buffered = buffered.slice(end + 1);
          this.receive(connection, line);
        }
      });
    }
    this.connection = connection;
    connection.ready = this.send(connection, 'initialize', {
      clientInfo: { name: 'dev-mods-dashboard', title: 'dev-mods dashboard', version: '1' },
    }).then(() => this.write(connection, { method: 'initialized' }));
    // A failed handshake starts over on the next request.
    connection.ready.catch(() => { if (this.connection === connection) void this.close(); });
    return connection;
  }

  private write(connection: Connection, message: object) {
    if ('socket' in connection.child) connection.child.socket.send(JSON.stringify(message));
    else connection.child.stdin.write(JSON.stringify(message) + '\n');
  }

  private send(connection: Connection, method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(id);
        reject(new Error(`codex app-server did not answer ${method}`));
      }, this.timeout);
      connection.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      this.write(connection, { id, method, params });
    });
  }

  private receive(connection: Connection, line: string) {
    let message: Message;
    try { message = JSON.parse(line) ?? {}; } catch { return; }
    if (message.method !== undefined) {
      // Any other request from the server would wait forever without an answer.
      if (message.id !== undefined) {
        if (!this.held.has(message.method)) this.write(connection, { id: message.id, error: { code: -32601, message: 'Not supported' } });
        else for (const listener of this.asked) listener(message.id, message.method, message.params);
      } else for (const listener of this.listeners.get(message.method) ?? []) listener(message.params);
      return;
    }
    const request = connection.pending.get(message.id as number);
    if (!request) return;
    connection.pending.delete(message.id as number);
    if (message.error) request.reject(new CodexError(message.error.message ?? 'codex app-server request failed'));
    else request.resolve(message.result);
  }
}
