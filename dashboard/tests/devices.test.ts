import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Devices, isDeviceName } from '../server/devices.ts';
import { replaceFile } from '../server/atomic.ts';

async function folder(t: { after: (callback: () => Promise<void>) => void }) {
  const path = await mkdtemp(join(tmpdir(), 'devices-'));
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 3 }));
  return path;
}

test('devices survive a restart, and the file holds a hash only', async t => {
  const directory = await folder(t);
  const devices = new Devices(directory, () => 1000);
  await devices.load();
  assert.equal(devices.error, undefined);
  const [phone, tablet] = [await devices.add(' iPhone '), await devices.add('Tablet')];
  assert.match(phone, /^[a-f0-9]{64}$/);
  const text = await readFile(join(directory, 'devices.json'), 'utf8');
  assert.ok(!text.includes(phone) && !text.includes(tablet));
  const [first] = JSON.parse(text).devices;
  assert.deepEqual(first, { id: first.id, name: 'iPhone', hash: createHash('sha256').update(phone).digest('hex'), added: 1000, used: 1000 });
  if (process.platform !== 'win32') assert.equal((await stat(join(directory, 'devices.json'))).mode & 0o777, 0o600);

  const again = new Devices(directory);
  await again.load();
  assert.equal(again.find(phone), first.id);
  assert.equal(again.find('0'.repeat(64)), undefined);
  assert.equal(again.find(first.hash), undefined, 'the hash itself is no token');
  await again.remove(first.id);
  assert.equal(again.find(phone), undefined);
  assert.ok(again.find(tablet));
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'devices.json'), 'utf8')).devices.map((item: { name: string }) => item.name), ['Tablet']);
});

test('a file that can\'t be read lets nobody in and stays as it is', async t => {
  const directory = await folder(t);
  const file = join(directory, 'devices.json');
  const good = { id: 'a'.repeat(16), name: 'iPhone', hash: 'b'.repeat(64), added: 1, used: 1 };
  for (const text of ['{', 'null', '[]', '{"v":2,"devices":[]}', '{"v":1}', JSON.stringify({ v: 1, devices: [{ ...good, hash: 'short' }] }),
    JSON.stringify({ v: 1, devices: [good, good] }), JSON.stringify({ v: 1, devices: [null] })]) {
    await writeFile(file, text, 'utf8');
    const devices = new Devices(directory);
    await devices.load();
    assert.match(devices.error ?? '', /devices\.json can't be read/, text);
    assert.deepEqual(devices.all(), []);
    await assert.rejects(devices.add('iPhone'), /can't be read/);
    await devices.close();
    assert.equal(await readFile(file, 'utf8'), text);
    // Renamed by the owner, it starts anew.
    await rm(file);
    await devices.load();
    assert.equal(devices.error, undefined);
    assert.ok(devices.find(await devices.add('iPhone')));
  }
});

test('a removed device is refused at once, also when the file can\'t be written', async t => {
  const directory = await folder(t);
  let full = false;
  const devices = new Devices(directory, Date.now, async (file, text) => { if (full) throw new Error('disk full'); await replaceFile(file, text); });
  await devices.load();
  const token = await devices.add('iPhone');
  const id = devices.find(token)!;
  full = true;
  const removal = devices.remove(id);
  assert.equal(devices.find(token), undefined);
  await assert.rejects(removal, /disk full/);
  assert.deepEqual(devices.all().map(item => item.refused), [true]);
  await assert.rejects(devices.add('Other'), /disk full/);
  full = false;
  await devices.remove(id);
  assert.deepEqual(devices.all(), []);
});

test('the last use is written now and then, and at close', async t => {
  const directory = await folder(t);
  let now = 1_000_000;
  let writes = 0;
  const devices = new Devices(directory, () => now, async (file, text) => { writes++; await replaceFile(file, text); });
  await devices.load();
  const id = devices.find(await devices.add('iPhone'))!;
  devices.touch(id);
  now += 60_000;
  for (let i = 0; i < 5; i++) devices.touch(id);
  await devices.close();
  assert.equal(writes, 3);
  const again = new Devices(directory);
  await again.load();
  assert.equal(again.all()[0].used, now);
});

test('names are short and on one line', () => {
  for (const good of ['iPhone', 'Zoë’s phone', '電話', 'x'.repeat(40)]) assert.ok(isDeviceName(good), good);
  for (const bad of ['', '  ', 'a\nb', 'x'.repeat(41), 'a\u202eb', 5, undefined]) assert.ok(!isDeviceName(bad), String(bad));
});
