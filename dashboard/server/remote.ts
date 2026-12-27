/** Remote mode: a second listener on loopback, which only the Tailscale route points to, and the phones that may use it.
 * All that arrives there counts as remote, whatever its headers say. */
import { randomInt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import type { Pairing, RemoteState } from '../types.ts';
import { isDeviceName, type Devices } from './devices.ts';
import { Refused } from './git.ts';
import { answer, readJson } from './http.ts';
import { pairPage, pairPolicy } from './pairPage.ts';

/** One line that says why remote mode is not on. */
export class Problem extends Error {
  /** Where the owner can solve it. */
  readonly consent?: string;
  constructor(message: string, consent?: string) { super(message); this.consent = consent; }
}
export const HTTPS = 'Tailscale needs your permission for HTTPS on this tailnet.';

/** What publishes the listener on the tailnet. */
export type Tunnel = {
  /** This machine's MagicDNS name, in lower case. */
  name: () => Promise<string>;
  /** Resolves once the route is up. `consent` gets the address where the owner has to allow HTTPS first. */
  open: (port: number, name: string, consent: (link: string) => void) => Promise<{ ended: Promise<void> }>;
  /** Takes the route down. */
  close: () => Promise<void>;
};

export type Listener = { port: number; close: () => Promise<void> };

/** What the page can ask for. */
export type RemoteRequests = {
  state: () => RemoteState;
  pair: () => Promise<Pairing>;
  remove: (id: string, asking?: ServerResponse) => Promise<void>;
  /** Turns it on until the dashboard stops, and answers what came of it. */
  turnOn: () => Promise<string>;
};

const COOKIE = '__Host-dev-mods-device';
/** 400 days, the longest that browsers keep a cookie. */
const COOKIE_AGE = 34_560_000;
const cookieFor = (token: string) => `${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_AGE}`;
const CODE_LASTS = 10 * 60_000;
const GUESSES = 10;
/** Crockford's base32: nothing in it looks like something else. */
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const plain = (code: string) => code.toUpperCase().replace(/[\s-]/g, '').replaceAll('O', '0').replace(/[IL]/g, '1');
/** What a phone never gets, paired or not. */
const LOCAL = ['/api/instance', '/api/pairing', '/api/remote'];

/** What a browser reads without its cookies when the owner adds the page to the home screen: a name and pictures. */
const SHORTCUT = ['/manifest.webmanifest', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png'];

const deviceToken = (request: IncomingMessage) => (request.headers.cookie ?? '').split(';').map(part => part.trim().split('='))
  .find(([name, value]) => name === COOKIE && /^[a-f0-9]{64}$/.test(value ?? ''))?.[1];

/** A request that some proxy passed on, such as a serve route that points to the dashboard's own port. */
export const forwarded = ({ headers }: IncomingMessage) => Object.keys(headers).some(name =>
  name === 'forwarded' || name.startsWith('x-forwarded-') || name.startsWith('tailscale-'));

type Options = {
  devices: Devices; tunnel: Tunnel; say?: (line: string) => void; now?: () => number;
  /** How long to wait after a route that worked ended, and after one that did not come up. `check`: how often one that works is looked at. */
  again?: { soon: number; later: number; check?: number };
};

export class Remote implements RemoteRequests {
  private mode: RemoteState['mode'] = 'off';
  private problem: string | undefined;
  private consent: string | undefined;
  private name: string | undefined;
  private said = '';
  private code: { text: string; expires: number; wrong: number } | undefined;
  /** The answers under way per device, such as its event stream. */
  private readonly held = new Map<string, Set<ServerResponse>>();
  private listen: (() => Promise<Listener>) | undefined;
  private changed = () => {};
  private running: Promise<void> | undefined;
  private closed = false;
  private waking = new AbortController();
  private waiters: (() => void)[] = [];
  private readonly devices: Devices;
  private readonly tunnel: Tunnel;
  private readonly say: (line: string) => void;
  private readonly now: () => number;
  private readonly again: { soon: number; later: number; check?: number };

  constructor({ devices, tunnel, say = console.log, now = Date.now, again = { soon: 2000, later: 60_000 } }: Options) {
    this.devices = devices;
    this.tunnel = tunnel;
    this.say = say;
    this.now = now;
    this.again = again;
  }

  /** `listen` opens the second listener; `changed` tells the pages. */
  attach(listen: () => Promise<Listener>, changed: () => void) {
    this.listen = listen;
    this.changed = changed;
  }

  state(): RemoteState {
    const code = this.open();
    return {
      mode: this.mode, ...this.name && { address: `https://${this.name}/` }, ...this.problem && { problem: this.problem },
      ...this.consent && { consent: this.consent },
      devices: this.devices.all().map(device => ({ ...device, connected: (this.held.get(device.id)?.size ?? 0) > 0 })),
      ...this.devices.error && { devicesError: this.devices.error }, ...code && { pairing: { expires: code.expires } },
    };
  }

  /** Keeps trying until `close`. */
  start() {
    if (this.closed) return;
    this.running ??= this.run();
  }

  async turnOn() {
    if (this.closed) throw new Refused('The dashboard is stopping');
    if (this.mode !== 'on' && !this.consent) {
      const settled = new Promise<void>(done => { this.waiters.push(done); });
      this.start();
      this.waking.abort();
      await settled;
    } else if (this.consent) this.waking.abort();
    return this.line();
  }

  private line() {
    return this.mode === 'on' ? `Phone access is on at https://${this.name}/. Pair a phone under Update.` : `Phone access is not on. ${[this.problem ?? 'The dashboard is stopping', this.consent].filter(Boolean).join(' ')}`;
  }

  private show(mode: RemoteState['mode'], problem?: string, consent?: string) {
    this.mode = mode;
    this.problem = problem;
    this.consent = consent;
    if (mode === 'on' || mode === 'problem') {
      const line = this.line();
      if (line !== this.said) this.say(line);
      this.said = line;
      for (const done of this.waiters.splice(0)) done();
    }
    this.changed();
  }

  private async run() {
    while (!this.closed) {
      let wait = this.again.later;
      // From here on, so that one who asks while a try fails does not wait for the whole pause.
      this.waking = new AbortController();
      // A problem stays on the page during the next try.
      if (this.mode === 'off') this.show('starting');
      let listener: Listener | undefined;
      try {
        const name = await this.tunnel.name();
        if (this.closed) break;
        this.name = name;
        listener = await this.listen!();
        if (this.closed) break;
        const { ended } = await this.tunnel.open(listener.port, name, link =>
          this.show('problem', HTTPS, link));
        const from = this.now();
        if (!this.closed) this.show('on');
        const why = await this.watch(ended, name);
        // One that keeps ending is not tried over and over.
        if (this.now() - from >= this.again.later) wait = this.again.soon;
        if (!this.closed) this.show('problem', why);
      } catch (error) {
        if (!this.closed) {
          if (error instanceof Problem) this.show('problem', error.message, error.consent);
          else this.show('problem', 'Tailscale could not be started.');
        }
      } finally {
        this.name = undefined;
        this.code = undefined;
        await this.tunnel.close().catch(() => {});
        await listener?.close();
      }
      if (this.closed) break;
      await setTimeout(wait, undefined, { signal: this.waking.signal }).catch(() => {});
    }
  }

  /** Waits until the route ends or can't work any more, such as after a sign-out or with a new name, and answers why. */
  private async watch(ended: Promise<void>, name: string): Promise<string> {
    let failed = 0;
    for (;;) {
      const pause = new AbortController();
      const over = await Promise.race([ended.then(() => true),
        setTimeout(this.again.check ?? 60_000, false, { signal: pause.signal }).catch(() => false)]);
      pause.abort();
      if (over) return 'The Tailscale route ended. Trying again.';
      try {
        if (await this.tunnel.name() !== name) return 'The name of this machine on the tailnet changed. Trying again.';
        failed = 0;
      } catch (error) {
        // Once can be a slow answer.
        if (++failed > 1) return error instanceof Problem ? error.message : 'Tailscale does not answer. Trying again.';
      }
    }
  }

  /** The code that counts now. */
  private open() {
    if (this.code && this.now() >= this.code.expires) this.code = undefined;
    return this.code;
  }

  /** Makes a new code. The one before it no longer counts. */
  async pair(): Promise<Pairing> {
    if (this.devices.error) await this.devices.load();
    if (this.devices.error) throw new Refused(this.devices.error);
    if (this.mode !== 'on' || !this.name) throw new Refused('Phone access is not on');
    const text = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    const expires = this.now() + CODE_LASTS;
    this.code = { text, expires, wrong: 0 };
    this.changed();
    const code = `${text.slice(0, 4)}-${text.slice(4)}`;
    return { code, link: `https://${this.name}/pair#${code}`, expires };
  }

  /** Uses the code up when it is the right one. There is no `await` in here, so two requests can't both use it. */
  private take(given: string): boolean {
    const code = this.open();
    if (!code) return false;
    const [supplied, secret] = [Buffer.from(plain(given)), Buffer.from(code.text)];
    const right = supplied.length === secret.length && timingSafeEqual(supplied, secret);
    if (!right) code.wrong++;
    if (right || code.wrong >= GUESSES) { this.code = undefined; this.changed(); }
    return right;
  }

  /** The device gets nothing from here on. `asking` is the answer to the request for it, which still goes out. */
  async remove(id: string, asking?: ServerResponse) {
    const removed = this.devices.remove(id);
    for (const response of this.held.get(id) ?? []) if (response !== asking) response.destroy();
    this.changed();
    try { await removed; }
    finally { this.changed(); }
  }

  /** Decides on a request to the remote listener. False: it is answered. */
  async admit(request: IncomingMessage, response: ServerResponse, pathname: string, token: string): Promise<boolean> {
    const { headers, method } = request;
    response.setHeader('X-Frame-Options', 'DENY');
    const refuse = () => { response.writeHead(403).end(); return false; };
    const page = (status: number) => {
      response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': pairPolicy }).end(pairPage);
      return false;
    };
    if (!this.name || (headers.host ?? '').toLowerCase().replace(/:443$/, '') !== this.name
      || headers['tailscale-funnel-request'] !== undefined) return refuse();
    const looks = method === 'GET' && !pathname.startsWith('/api/');
    // Other machines of a tailnet are the same site, so the cookie's SameSite does not keep their pages out.
    const site = headers['sec-fetch-site'];
    if (!looks && ((site !== undefined && site !== 'same-origin')
      || (headers.origin !== undefined && headers.origin !== `https://${this.name}`))) return refuse();
    if (method === 'POST' && pathname === '/api/pair') { await this.pairing(request, response); return false; }
    if (looks && pathname === '/pair') return page(200);
    if (looks && SHORTCUT.includes(pathname)) return true;
    const cookie = deviceToken(request);
    const id = cookie && this.devices.find(cookie);
    if (!cookie || !id) return looks ? page(403) : refuse();
    this.hold(id, response);
    if (method === 'GET' && pathname === '/api/session') {
      response.setHeader('Set-Cookie', cookieFor(cookie));
      answer(response, 200, { token });
      return false;
    }
    return LOCAL.includes(pathname) ? refuse() : true;
  }

  private hold(id: string, response: ServerResponse) {
    const open = this.held.get(id) ?? new Set();
    this.held.set(id, open.add(response));
    this.devices.touch(id);
    response.on('close', () => {
      open.delete(response);
      this.devices.touch(id);
    });
  }

  private async pairing(request: IncomingMessage, response: ServerResponse) {
    const { code, name } = await readJson(request) ?? {};
    if (typeof code !== 'string' || !isDeviceName(name)) {
      answer(response, 400, { message: 'Enter the code and a name of up to 40 characters.' }); return;
    }
    if (!this.take(code)) {
      answer(response, 403, { message: 'This code does not work. Make a new one on the computer.' }); return;
    }
    let token: string;
    try { token = await this.devices.add(name); }
    catch {
      console.error('Dashboard phone access: devices.json could not be written');
      answer(response, 500, { message: 'The phone could not be saved. Make a new code on the computer and try again.' }); return;
    }
    response.setHeader('Set-Cookie', cookieFor(token));
    response.writeHead(204).end();
    this.changed();
  }

  async close() {
    this.closed = true;
    this.waking.abort();
    for (const done of this.waiters.splice(0)) done();
    await this.tunnel.close().catch(() => {});
    // A `tailscale status` that hangs must not hold up the stop. Nothing is opened after it.
    await Promise.race([this.running, setTimeout(3000, undefined, { ref: false })]);
    this.mode = 'off';
    await this.devices.close();
  }
}
