import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { adapters, commandLine, compareVersions, detect, parseVersion, updateRunner,
  type Adapter, type Result, type Run, type System } from '../server/agents.ts';

function machine(platform: 'win32' | 'darwin', files: string[], links: Record<string, string> = {}): System {
  const path = platform === 'win32' ? win32 : posix;
  return {
    platform, env: { PATH: [...new Set(files.map(file => path.dirname(file)))].join(path.delimiter) },
    exists: file => files.includes(file), realpath: file => links[file] ?? file,
  };
}

function fake(answers: Record<string, Partial<Result>> = {}) {
  const calls: string[] = [];
  const run = async (command: string[]) => {
    const line = [command[0].split(/[\\/]/).pop(), ...command.slice(1)].join(' ');
    calls.push(line);
    return { stdout: '1.2.3\n', stderr: '', exitCode: 0, ...answers[line] };
  };
  return { calls, run };
}

const [claude, codex, antigravity] = adapters('.', () => { throw new Error('no app-server'); });

const home = 'C:\\Users\\me\\AppData';
const cases: [Adapter, System, string][] = [
  [claude, machine('win32', ['C:\\Users\\me\\.local\\bin\\claude.exe']), 'native'],
  [claude, machine('win32', [`${home}\\Roaming\\npm\\claude.cmd`]), 'npm'],
  [antigravity, machine('win32', [`${home}\\Local\\agy\\bin\\agy.exe`]), 'native'],
  [codex, machine('win32', [`${home}\\Roaming\\npm\\codex.cmd`]), 'npm'],
  [codex, machine('win32', [`${home}\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe`]), 'standalone'],
  [codex, machine('win32', [`${home}\\Local\\Microsoft\\WinGet\\Links\\codex.exe`]), 'winget'],
  [codex, machine('darwin', ['/opt/homebrew/bin/codex'],
    { '/opt/homebrew/bin/codex': '/opt/homebrew/Caskroom/codex/1.2.3/codex' }), 'homebrew'],
  [codex, machine('darwin', ['/usr/local/bin/codex'],
    { '/usr/local/bin/codex': '/usr/local/lib/node_modules/@openai/codex/bin/codex.js' }), 'npm'],
  [codex, machine('darwin', ['/opt/tools/codex']), 'unknown'],
];

test('detects each CLI on Windows and macOS', async () => {
  for (const [adapter, system, install] of cases) {
    const found = await detect(adapter, { run: fake().run, system });
    assert.deepEqual([found?.version, found?.install], ['1.2.3', install], `${adapter.id} ${install}`);
  }
  assert.equal(await detect(claude, { run: fake().run, system: machine('darwin', []) }), undefined);
  const broken = fake({ 'claude --version': { exitCode: 1 } });
  assert.equal(await detect(claude, { run: broken.run, system: machine('darwin', ['/a/claude']) }), undefined);
});

async function updating(adapter: Adapter, system: System, answers: Record<string, Partial<Result>> = {}) {
  const found = await detect(adapter, { run: fake().run, system });
  const { calls, run } = fake(answers);
  await adapter.update(found!, { run, system });
  return calls;
}

test('update commands per install method', async () => {
  const mac = (install: string, extra: string) => machine('darwin', ['/opt/homebrew/bin/codex', `/opt/homebrew/bin/${extra}`],
    { '/opt/homebrew/bin/codex': install });
  assert.deepEqual(await updating(claude, cases[0][1]), ['claude.exe update']);
  assert.deepEqual(await updating(antigravity, cases[2][1]), ['agy.exe update']);
  assert.deepEqual(await updating(codex, cases[4][1]), ['codex.exe update']);
  assert.deepEqual(await updating(codex, mac('/opt/homebrew/Cellar/codex/1/bin/codex', 'brew')), ['brew upgrade codex']);
  assert.deepEqual(await updating(codex, mac('/opt/homebrew/Caskroom/codex/1/codex', 'brew')),
    ['brew upgrade --cask codex']);
  const winget = machine('win32', [`${home}\\Local\\Microsoft\\WinGet\\Links\\codex.exe`, 'C:\\apps\\winget.exe']);
  const flags = 'winget.exe upgrade --id OpenAI.Codex --exact --silent --disable-interactivity '
    + '--accept-source-agreements --accept-package-agreements';
  assert.deepEqual(await updating(codex, winget), [flags]);
  // WinGet fails when there is nothing newer.
  assert.deepEqual(await updating(codex, winget, { [flags]: { exitCode: 0x8A15002B } }), [flags]);
  await assert.rejects(updating(codex, cases[8][1]), /installed in an unknown way at \/opt\/tools\/codex/);
});

test('npm installs only a newer version', async () => {
  const system = machine('darwin', ['/usr/local/bin/codex', '/usr/local/bin/npm'],
    { '/usr/local/bin/codex': '/usr/local/lib/node_modules/@openai/codex/bin/codex.js' });
  const view = 'npm view @openai/codex version';
  assert.deepEqual(await updating(codex, system, { [view]: { stdout: '1.3.0\n' } }),
    [view, 'npm install -g @openai/codex@1.3.0']);
  for (const stdout of ['1.2.3\n', '1.0.0\n']) assert.deepEqual(await updating(codex, system, { [view]: { stdout } }), [view]);
});

test('never elevates', async () => {
  for (const [adapter, system] of cases.slice(0, 7)) {
    const calls = await updating(adapter, system.platform === 'win32'
      ? { ...system, env: { PATH: `${system.env.PATH};C:\\apps` }, exists: file => system.exists(file) || file.startsWith('C:\\apps\\') && file.endsWith('.exe') }
      : { ...system, exists: file => system.exists(file) || file.endsWith('brew') });
    assert.doesNotMatch(calls.join('\n'), /sudo|runas|elevat/i);
  }
  await assert.rejects(updating(claude, cases[0][1], { 'claude.exe update': { exitCode: 1, stderr: 'Error: EACCES' } }),
    { message: 'the update needs elevated rights; run `claude update` yourself' });
  await assert.rejects(updating(claude, cases[0][1], { 'claude.exe update': { exitCode: 3, stderr: 'a\noffline\n' } }),
    { message: 'claude update exited 3: offline' });
});

test('versions and plugin lists', () => {
  assert.equal(parseVersion('codex-cli 0.90.0-alpha.1\n'), '0.90.0-alpha.1');
  assert.equal(parseVersion('none'), undefined);
  assert.ok(compareVersions('1.10.0', '1.9.0') > 0);
  assert.ok(compareVersions('1.0.0-alpha.2', '1.0.0') < 0);
  assert.ok(compareVersions('1.0.0-alpha.10', '1.0.0-alpha.9') > 0);
  assert.deepEqual(claude.installedPlugins.parse('[{"id":"py-flow@claude-mods","version":"1.0.0"},{"id":"a@other","version":"2"}]'),
    { 'py-flow': '1.0.0' });
  const scopes = ['1.10.0', '1.9.0', '1.11.0'].map(version => ({ id: 'py-flow@claude-mods', version }));
  assert.deepEqual(claude.installedPlugins.parse(JSON.stringify(scopes)), { 'py-flow': '1.9.0' });
  assert.deepEqual(codex.installedPlugins.parse('{"installed":[{"pluginId":"py-flow@claude-mods","version":"1.0.0"}]}'),
    { 'py-flow': '1.0.0' });
  assert.deepEqual(antigravity.installedPlugins.parse('[{"name":"py-flow","version":"1.0.0"}]'), { 'py-flow': '1.0.0' });
});

test('reading Antigravity limits never starts its updater, which opens a window', async () => {
  const output = await readFile(new URL('fixtures/agy-usage.json', import.meta.url), 'utf8');
  const calls: unknown[] = [];
  const run: Run = async (command, env) => { calls.push([command, env]); return { stdout: output, stderr: '', exitCode: 0 }; };
  const system = cases[2][1];
  const found = { path: 'agy.exe', version: '1.2.3', install: 'native' } as const;
  assert.equal((await antigravity.limits!(found, { run, system })).length, 1);
  await antigravity.update(found, { run, system });
  assert.deepEqual(calls, [[['agy.exe', 'usage', '--json'], { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }],
    [['agy.exe', 'update'], undefined]]);
});

test('runs a command without the login and session of the environment around it', async t => {
  const names = ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDECODE'];
  const before = names.map(name => process.env[name]);
  t.after(() => names.forEach((name, index) => {
    if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index];
  }));
  for (const name of names) process.env[name] = 'around';
  const print = [process.execPath, '-p', 'JSON.stringify([process.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.CLAUDECODE, process.env.GH_PROMPT_DISABLED])'];
  assert.deepEqual(JSON.parse((await updateRunner(process.cwd())(print)).stdout), [null, null, '1']);
});

test('runs a command, a Windows shim included', async t => {
  const result = await updateRunner(process.cwd())([process.execPath, '-e', 'console.error("no"); process.exit(2)']);
  assert.deepEqual([result.exitCode, result.stderr.trim()], [2, 'no']);
  const print = [process.execPath, '-p', 'process.env.EXTRA + process.env.GH_PROMPT_DISABLED'];
  assert.equal((await updateRunner(process.cwd())(print, { EXTRA: 'x' })).stdout.trim(), 'x1');
  assert.deepEqual(commandLine(['C:\\a b\\npm.cmd', 'view'], 'win32').args, ['/d', '/s', '/c', '""C:\\a b\\npm.cmd" "view""']);
  if (process.platform !== 'win32') return;
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const folder = await mkdtemp(win32.join(tmpdir(), 'a shim '));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const shim = win32.join(folder, 'tool.cmd');
  await writeFile(shim, '@echo %~1\r\n');
  assert.equal((await updateRunner(folder)([shim, '1.2.3'])).stdout.trim(), '1.2.3');
});
