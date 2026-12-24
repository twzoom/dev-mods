/** The paired phones, in `~/.dev-mods/devices.json`. It holds a hash of each device's token, never the token. */
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { replaceFile, whenFree } from './atomic.ts';

export type Device = { id: string; name: string; hash: string; added: number; used: number };

/** How often the time of the last use is written. */
const USED_EVERY = 10 * 60_000;
const FILE = 'devices.json';

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const time = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
/** 1 to 40 characters on one line. */
export const isDeviceName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && /^[^\p{Cc}\p{Cf}\u2028\u2029]{1,40}$/u.test(value);

function parse(text: string): Device[] {
  const file = JSON.parse(text) as { v?: unknown; devices?: unknown } | null;
  if (file?.v !== 1 || !Array.isArray(file.devices)) throw new Error('another format');
  const ids = new Set<string>();
  return file.devices.map((item: Partial<Device> | null) => {
    const { id, name, hash, added, used } = item ?? {};
    if (typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id) || ids.has(id) || !isDeviceName(name)
      || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || !time(added) || !time(used)) throw new Error('a wrong device');
    ids.add(id);
    return { id, name, hash, added, used };
  });
}

export class Devices {
  /** Why no device gets in. The file is then left as it is. */
  error: string | undefined;
  private list: Device[] = [];
  /** Removed. The file may still name them, until the next write that works. */
  private readonly refused = new Set<string>();
  private writing: Promise<unknown> = Promise.resolve();
  private written = 0;
  private dirty = false;
  private readonly file: string;
  private readonly now: () => number;
  private readonly replace: typeof replaceFile;

  constructor(directory: string, now = Date.now, replace: typeof replaceFile = replaceFile) {
    this.file = join(directory, FILE);
    this.now = now;
    this.replace = replace;
  }

  async load() {
    try {
      this.list = parse(await whenFree(() => readFile(this.file, 'utf8')));
      this.error = undefined;
    } catch (error) {
      this.list = [];
      this.error = (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined
        : `~/.dev-mods/${FILE} can't be read, so no phone gets in. Rename it and pair your phones again.`;
    }
  }

  all() { return this.list.map(({ id, name, added, used }) => ({ id, name, added, used, ...this.refused.has(id) && { refused: true as const } })); }

  /** The device with this token. */
  find(token: string): string | undefined {
    const hash = hashOf(token);
    const device = this.list.find(item => item.hash === hash);
    return device && !this.refused.has(device.id) ? device.id : undefined;
  }

  /** Notes a use. It is written now and then only, as it is not worth a write per request. */
  touch(id: string) {
    const device = this.list.find(item => item.id === id);
    if (!device) return;
    device.used = this.now();
    this.dirty = true;
    if (device.used - this.written < USED_EVERY) return;
    this.written = device.used;
    this.write(list => list).catch(() => {});
  }

  /** Adds a device and answers its token, once the file names it. */
  async add(name: string): Promise<string> {
    const token = randomBytes(32).toString('hex');
    const now = this.now();
    await this.write(list => [...list, { id: randomBytes(8).toString('hex'), name: name.trim(), hash: hashOf(token), added: now, used: now }]);
    return token;
  }

  /** The device gets nothing from here on, also when the file can't be written. */
  async remove(id: string) {
    this.refused.add(id);
    await this.write(list => list);
  }

  async close() {
    if (this.dirty) await this.write(list => list).catch(() => {});
    await this.writing;
  }

  /** One write at a time. The list changes only once the file did. */
  private write(change: (list: Device[]) => Device[]): Promise<void> {
    const done = this.writing.then(async () => {
      if (this.error) throw new Error(this.error);
      const next = change(this.list).filter(item => !this.refused.has(item.id));
      this.dirty = false;
      try { await this.replace(this.file, `${JSON.stringify({ v: 1, devices: next }, null, 2)}\n`); }
      catch (error) { this.dirty = true; throw error; }
      this.list = next;
    });
    this.writing = done.catch(() => {});
    return done;
  }
}
