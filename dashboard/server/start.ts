import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSettings } from './settings.ts';
import { discover } from './repos.ts';
import { sampleRepos } from './sample.ts';
import { serve } from './http.ts';
import { acquire } from './lock.ts';
import { build } from './build.ts';

const checkout = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const web = join(checkout, 'dashboard', 'web');
const directory = join(homedir(), '.dev-mods');

function browser(port: number, token: string) {
  const url = `http://127.0.0.1:${port}/#${token}`;
  const command = process.platform === 'win32' ? 'rundll32.exe' : 'open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', error => console.error('Could not open browser:', error.message));
  child.unref();
}

async function main() {
  const args = process.argv.slice(2);
  const sample = args.includes('--sample');
  const portIndex = args.indexOf('--port');
  const preview = portIndex >= 0;
  const port = preview ? Number(args[portIndex + 1]) : 4180;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (preview && !sample)) {
    throw new Error('Use --sample --port PORT for an isolated preview');
  }
  if (args.some((arg, index) => arg !== '--sample' && arg !== '--port' && !(preview && index === portIndex + 1))) {
    throw new Error('Unknown dashboard argument');
  }
  const lock = preview ? undefined : await acquire(directory);
  if (lock?.existing) {
    browser(lock.existing.port!, lock.existing.token!);
    return;
  }
  try {
    await build(web, directory);
    const settings = sample ? undefined : await loadSettings(directory, checkout);
    const running = await serve({
      port, fixed: preview, preview, web: join(web, 'dist'), sample,
      repos: () => settings ? discover(settings) : Promise.resolve(sampleRepos),
    });
    try {
      await lock?.publish?.(running.port, running.token);
    } catch (error) {
      await running.close();
      throw error;
    }
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await running.close();
      await lock?.release?.();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    if (!preview) browser(running.port, running.token);
    console.log(`Dashboard listening on http://127.0.0.1:${running.port}`);
  } catch (error) {
    await lock?.release?.();
    throw error;
  }
}

main().catch(error => {
  console.error((error as Error).message);
  process.exitCode = 1;
});

