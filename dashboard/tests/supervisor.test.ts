import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(new URL('./fixtures/swapping.ts', import.meta.url));

async function start(t: TestContext, code: string) {
  const directory = await mkdtemp(join(tmpdir(), 'supervisor-'));
  const log = join(directory, 'log');
  const child = spawn(process.execPath, [file, log, code], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  t.after(async () => {
    child.kill();
    await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return { child, lines: async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) };
}

test('the next dashboard gets what the one before left, and its exit code counts', async t => {
  const { child, lines } = await start(t, '3');
  assert.deepEqual(await once(child, 'exit'), [3, null]);
  const [first, second, ...more] = await lines();
  assert.deepEqual([first.handoff, second.handoff, more], [undefined, { port: 4180, token: 'secret', remote: true }, []]);
  assert.notEqual(first.pid, second.pid);
});

test('a dashboard whose supervisor is gone hears of it', async t => {
  const { child, lines } = await start(t, 'wait');
  await once(child.stdout!, 'data');
  const { pid } = (await lines()).at(-1);
  child.kill('SIGKILL');
  await once(child, 'exit');
  for (let tries = 0; tries < 200; tries++) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise(done => setTimeout(done, 25));
  }
  process.kill(pid);
  assert.fail('It still runs');
});
