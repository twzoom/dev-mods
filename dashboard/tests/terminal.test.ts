import { test } from 'node:test';
import assert from 'node:assert/strict';
import { folderCommand, open, terminalCommand, windowsTerminal, joinedBy, listOpen, processList } from '../server/terminal.ts';

const claude = 'C:\\Program Files\\claude.exe';
const id = '6c509b42';

test('Windows Terminal gets a new window in the folder, semicolons escaped', () => {
  const command = terminalCommand('win32', 'C:\\dev\\a b;c', claude, ['attach', id], 'C:\\apps\\wt.exe');
  assert.deepEqual(command, { file: 'C:\\apps\\wt.exe',
    args: ['-w', 'new', 'new-tab', '-d', 'C:\\dev\\a b\\;c', claude, 'attach', id] });
});

test('PowerShell opens the window without reading the paths as code', () => {
  const command = terminalCommand('win32', "C:\\dev\\it's $x", claude, ['resume', id]);
  assert.equal(command.file, 'powershell.exe');
  assert.equal(command.cwd, "C:\\dev\\it's $x");
  assert.deepEqual(command.env, { DASHBOARD_PROGRAM: claude });
  assert.equal(command.args.at(-1),
    `Start-Process -FilePath $env:DASHBOARD_PROGRAM -ArgumentList 'resume','${id}' -ErrorAction Stop`);
});

test('macOS Terminal gets one quoted line', () => {
  const command = terminalCommand('darwin', "/dev/it's a; b", '/opt/codex', ['resume', id]);
  assert.equal(command.file, '/usr/bin/osascript');
  assert.equal(command.args.at(-1), `cd '/dev/it'\\''s a; b' && exec '/opt/codex' 'resume' '${id}'`);
});

test('other words and systems are refused', () => {
  assert.throws(() => terminalCommand('win32', 'C:\\dev', claude, ['attach', undefined as never]), /Unexpected session ID/);
  const local = terminalCommand('win32', 'C:\\dev', 'codex.exe', ['resume', '--remote', 'unix://', id]);
  assert.ok(local.args.at(-1)!.includes(`'resume','--remote','unix://','${id}'`));
  assert.throws(() => terminalCommand('win32', 'C:\\dev', 'codex.exe', ['resume', '--remote', 'ws://other', id]));
  assert.throws(() => terminalCommand('darwin', '/dev', '/opt/codex', ['resume', 'a b']), /session ID/);
  assert.throws(() => terminalCommand('linux', '/dev', '/opt/codex', ['resume', id]), /Windows or macOS/);
  assert.throws(() => folderCommand('linux', '/dev'), /Windows or macOS/);
  assert.deepEqual(folderCommand('darwin', '/dev').args, ['/dev']);
});

test('tells which sessions a terminal is on', () => {
  const session = { host: 'claude' as const, id: '6c509b42-0000-4000-8000-000000000000', short: '6c509b42', name: 'orchard-7' };
  for (const line of ['"C:\\Users\\me\\.local\\bin\\claude.exe" attach 6c509b42 ', '/opt/claude attach 6c509b42', 'claude attach "orchard-7"', 'claude attach 6C50',
    'node /opt/claude-code/cli.js attach 6c509b42']) assert.equal(joinedBy([line], session), true, line);
  for (const line of ['claude attach 7d61', 'claude stop 6c509b42', 'claude --bg --resume 6c509b42 -- attach it', 'git attach 6c509b42', 'claude']) {
    assert.equal(joinedBy([line], session), false, line);
  }
  for (const [line, open] of [['"C:\\bin\\claude.exe" agents', true], ['claude agents --cwd /dev', true], ['claude agents --json --all', false], ['claude attach 6c509b42', false]] as const) {
    assert.equal(listOpen([line]), open, line);
  }
  // An agent's prompt is part of its command.
  const prompt = '"C:\\bin\\claude.exe" --session-id 1 -- "Why do my Claude agents stop? I ran claude attach 6c509b42 and codex resume 019a-b"';
  assert.deepEqual([listOpen([prompt]), joinedBy([prompt], session), joinedBy([prompt], { host: 'codex', id: '019a-b' })], [false, false, false]);
  assert.match(processList('win32')!.at(-1)!, /-replace '\\s\+', ' '/);
  const codex = { host: 'codex' as const, id: '019a-b' };
  assert.equal(joinedBy(['"C:\\bin\\codex.exe" resume --remote unix:// 019a-b'], codex), true);
  assert.equal(joinedBy(['codex app-server daemon', 'codex resume --remote unix:// 019a-c'], codex), false);
  // Windows Terminal keeps the command it was opened with.
  assert.doesNotMatch(processList('win32')!.at(-1)!, /WindowsTerminal/);
  assert.equal(processList('linux'), undefined);
});

test('finds the Windows Terminal alias on PATH', () => {
  const exists = (path: string) => path === 'C:\\two\\wt.exe';
  assert.equal(windowsTerminal({ PATH: 'C:\\one;relative;C:\\two' }, exists), 'C:\\two\\wt.exe');
  assert.equal(windowsTerminal({ Path: 'C:\\one' }, exists), undefined);
});

test('a window that does not open is an error', async () => {
  const node = (code: string) => ({ file: process.execPath, args: ['-e', code], hidden: true });
  await open(node(''));
  await assert.rejects(open(node('process.exit(3)')), /exit code 3/);
  await open({ ...node('process.exit(1)'), unchecked: true });
  await assert.rejects(open({ file: 'no-such-program', args: [] }), /Could not open a window/);
});
