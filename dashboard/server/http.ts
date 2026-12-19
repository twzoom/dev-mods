import { createServer, type ServerResponse } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { Repo } from './repos.ts';
import type { Quota } from './github.ts';

export type State = { sample: boolean; repos: Repo[]; budgets?: Record<string, Record<string, Quota>> };
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
};

export async function serve(options: {
  port: number; fixed?: boolean; preview?: boolean; web: string;
  sample: boolean; repos: () => Promise<Repo[]>; scanInterval?: number;
  snapshot?: (repos: Repo[]) => Promise<Omit<State, 'sample'>>;
}) {
  const token = randomBytes(32).toString('hex');
  const readState = async (): Promise<State> => {
    const repos = await options.repos();
    return { sample: options.sample, ...(options.snapshot ? await options.snapshot(repos) : { repos }) };
  };
  let state = await readState();
  const clients = new Set<ServerResponse>();
  const send = (response: ServerResponse) => response.write(`data: ${JSON.stringify(state)}\n\n`);
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const port = (server.address() as { port: number }).port;
    if (![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(request.headers.host ?? '')) {
      response.writeHead(403).end(); return;
    }
    const supplied = Buffer.from(String(request.headers['x-dashboard-token'] ?? ''));
    const secret = Buffer.from(token);
    const authorized = supplied.length === secret.length && timingSafeEqual(supplied, secret);
    let pathname: string;
    try { pathname = decodeURIComponent((request.url ?? '').split('?')[0]); }
    catch { response.writeHead(400).end(); return; }
    if (request.method === 'GET' && pathname === '/api/instance') {
      const challenge = new URL(request.url!, 'http://localhost').searchParams.get('challenge');
      if (!challenge || !/^[a-f0-9]{64}$/.test(challenge)) {
        response.writeHead(400).end(); return;
      }
      response.writeHead(200, { 'Content-Type': 'text/plain' })
        .end(createHmac('sha256', token).update(challenge).digest('hex'));
      return;
    }
    if (request.method === 'POST' || pathname.startsWith('/api/')) {
      if (!authorized) { response.writeHead(403).end(); return; }
      if (request.method === 'GET' && pathname === '/api/state') {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(state)); return;
      }
      if (request.method === 'GET' && pathname === '/api/events') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        clients.add(response);
        send(response);
        response.on('close', () => clients.delete(response));
        return;
      }
      response.writeHead(404).end(); return;
    }
    if (request.method !== 'GET') { response.writeHead(405).end(); return; }
    if (options.preview && pathname === '/') {
      // Fragments are not sent to the server. The preview entrypoint is distinct.
      response.writeHead(302, { Location: `/index.html#${token}` }).end(); return;
    }
    const root = resolve(options.web);
    const file = resolve(join(root, pathname === '/' ? 'index.html' : pathname));
    if (!file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
    try {
      const data = await readFile(file);
      response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' });
      response.end(data);
    } catch {
      if (!response.headersSent) response.writeHead(404);
      response.end();
    }
  });
  let port = options.port;
  for (;;) {
    try {
      await new Promise<void>((success, failure) => {
        server.once('error', failure);
        server.listen(port, '127.0.0.1', () => { server.off('error', failure); success(); });
      });
      break;
    } catch (error) {
      if (options.fixed || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= 65535) throw error;
      port++;
    }
  }
  let scanning = false;
  const timer = setInterval(async () => {
    if (scanning) return;
    scanning = true;
    try {
      const next = await readState();
      if (JSON.stringify(next) !== JSON.stringify(state)) {
        state = next;
        for (const client of clients) send(client);
      }
    } catch (error) { console.error('Dashboard rescan:', (error as Error).message); }
    finally { scanning = false; }
  }, options.scanInterval ?? 3000);
  return {
    port: (server.address() as { port: number }).port, token,
    get subscribers() { return clients.size; },
    close: async () => {
      clearInterval(timer);
      for (const client of clients) client.end();
      await new Promise<void>(success => server.close(() => success()));
    },
  };
}
