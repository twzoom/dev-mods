/** Opens an agent in a terminal window, and folders in the file manager. */
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { win32 } from 'node:path';
import { agentEnv } from './agents.ts';
import type { SessionHost } from '../types.ts';

export type Open = { file: string; args: string[]; cwd?: string; env?: Record<string, string>;
  /** Windows would start a window hidden too, so only a helper without one is hidden. */
  hidden?: boolean;
  /** The exit code means nothing. */
  unchecked?: boolean };

/** Windows Terminal's alias, which `existsSync` can't follow. */
export function windowsTerminal(env = process.env, exists = (path: string) => { try { lstatSync(path); return true; } catch { return false; } }) {
  const directories = (env.PATH ?? env.Path ?? '').split(';').filter(win32.isAbsolute);
  return directories.map(directory => win32.join(directory, 'wt.exe')).find(exists);
}

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The command that opens a window in `folder` running `program` with `args`, which are plain words. */
export function terminalCommand(platform: string, folder: string, program: string, args: string[], wt?: string): Open {
  if (!args.every((word, index) => typeof word === 'string' && /^[\w-]+$/.test(word) ||
    (index === 2 && args[1] === '--remote' && word === 'unix://'))) throw new Error('Unexpected session ID');
  if (platform === 'darwin') {
    const script = 'on run argv\ntell application "Terminal"\nactivate\ndo script (item 1 of argv)\nend tell\nend run';
    const line = `cd ${quoted(folder)} && exec ${[program, ...args].map(quoted).join(' ')}`;
    return { file: '/usr/bin/osascript', args: ['-e', script, line], hidden: true };
  }
  if (platform !== 'win32') throw new Error('Open terminal needs Windows or macOS');
  if (wt) {
    // Windows Terminal reads a semicolon as the start of another command.
    const plain = (text: string) => text.replaceAll(';', '\\;');
    return { file: wt, args: ['-w', 'new', 'new-tab', '-d', plain(folder), plain(program), ...args] };
  }
  // The folder is the new window's because PowerShell runs in it; the program is passed outside the script.
  return {
    file: 'powershell.exe', cwd: folder, env: { DASHBOARD_PROGRAM: program }, hidden: true,
    args: ['-NoProfile', '-NonInteractive', '-Command',
      `Start-Process -FilePath $env:DASHBOARD_PROGRAM -ArgumentList ${args.map(word => `'${word}'`).join(',')} -ErrorAction Stop`],
  };
}

/** `short` is what `claude attach` takes, and a person can also give it the start of the ID or a part of the name. */
export type Joined = { host: SessionHost; id: string; short?: string; name?: string };

/**
 * The processes in which a CLI can show a session. Only the CLIs and Node, as Windows Terminal repeats the command it was opened
 * with as long as its window is open. One process is one line, as an agent's prompt is part of its command and can hold anything.
 */
export function processList(platform: string): string[] | undefined {
  if (platform === 'win32') {
    return ['powershell', '-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; '
      + `Get-CimInstance Win32_Process -Filter "Name='claude.exe' OR Name='codex.exe' OR Name='node.exe'" -ErrorAction Stop | ForEach-Object { $_.CommandLine -replace '\\s+', ' ' }`];
  }
  if (platform === 'darwin') return ['ps', '-axww', '-o', 'command='];
}

/** The words after the CLI in a command line, which can run by itself or in Node. Never look for words further on: a prompt can hold them. */
function wordsOf(line: string, cli: SessionHost) {
  const words = (line.match(/"[^"]*"|\S+/g) ?? []).map(word => word.replaceAll('"', ''));
  if (/(^|[\\/])node(\.exe)?$/i.test(words[0] ?? '')) words.shift();
  return new RegExp(cli, 'i').test(words.shift() ?? '') ? words : [];
}

/** Whether one of the command lines is a terminal on the session. One opened from Claude's own list has no such line. */
export function joinedBy(lines: string[], { host, id, short, name }: Joined) {
  return lines.some(line => {
    const [command, ...rest] = wordsOf(line, host);
    if (host === 'codex') return command === 'resume' && rest.includes(id);
    const word = command === 'attach' && rest.join(' ').toLowerCase();
    return Boolean(word) && (word === short || id.toLowerCase().startsWith(word as string) || Boolean(name?.toLowerCase().includes(word as string)));
  });
}

/** Whether Claude's own list of agents is open, which can show any of them without another process. */
export const listOpen = (lines: string[]) => lines.some(line => {
  const [command, ...rest] = wordsOf(line, 'claude');
  return command === 'agents' && !rest.some(word => ['--json', '--help', '-h'].includes(word));
});

export function folderCommand(platform: string, folder: string): Open {
  if (platform === 'win32') return { file: 'explorer.exe', args: [folder], unchecked: true };
  if (platform === 'darwin') return { file: '/usr/bin/open', args: [folder], hidden: true };
  throw new Error('Opening a folder needs Windows or macOS');
}

/** Starts the command. One that still runs after a moment has opened its window. */
export function open(command: Open, patience = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.file, command.args, {
      cwd: command.cwd, env: { ...agentEnv(), ...command.env }, stdio: 'ignore', windowsHide: command.hidden ?? false,
    });
    const timer = setTimeout(() => { child.unref(); resolve(); }, patience);
    child.on('error', error => { clearTimeout(timer); reject(new Error(`Could not open a window: ${error.message}`)); });
    child.on('exit', code => {
      clearTimeout(timer);
      if (code && !command.unchecked) reject(new Error(`Could not open a window: exit code ${code}`));
      else resolve();
    });
  });
}
