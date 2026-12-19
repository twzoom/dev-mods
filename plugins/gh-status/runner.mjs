import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { win32, resolve } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)

// npm and Codex install Node entrypoints beside their generated Windows shims.
// Only known layouts are supported; never interpret arbitrary wrapper code.
export function resolveCommand(command, args, {
  platform = process.platform, env = process.env, exists = existsSync, read = readFileSync,
} = {}) {
  if (platform !== 'win32') return [command, args]
  const path = win32
  const directories = (env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)
  const find = name => directories.map(dir => path.join(dir, name)).find(exists)
  const base = command.replace(/\.(exe|cmd|ps1)$/i, '')
  const executable = find(base + '.exe')
  if (executable) return [executable, args]
  const layouts = { npm: 'node_modules/npm/bin/npm-cli.js', npx: 'node_modules/npm/bin/npx-cli.js',
    codex: 'node_modules/@openai/codex/bin/codex.js' }
  const entry = layouts[base]
  if (!entry) throw Error('Unsupported executable')
  for (const dir of directories) {
    const shim = [path.join(dir, base + '.cmd'), path.join(dir, base + '.ps1')].find(exists)
    if (!shim) continue
    const script = path.join(dir, entry)
    const contents = String(read(shim, 'utf8')).replaceAll('\\', '/')
    if (!contents.includes(entry) || !exists(script)) throw Error('Unsupported shim')
    const localNode = path.join(dir, 'node.exe')
    const node = exists(localNode) ? localNode : find('node.exe')
    if (!node) throw Error('Missing Node executable')
    return [node, [script, ...args]]
  }
  throw Error('Missing executable')
}

export function commandRunner(directory, invoke = execute, timeout = 30000) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(GH_REPO$|GIT_)/i.test(key)) delete env[key]
  }
  Object.assign(env, { GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' })
  const options = { cwd: resolve(directory), env, timeout, windowsHide: true, maxBuffer: 8388608 }
  return async ([command, ...args]) => {
    try {
      const [file, argv] = resolveCommand(command, args)
      const { stdout } = await invoke(file, argv, options)
      return { stdout, stderr: '', exitCode: 0 }
    } catch (error) {
      // HTTP failures (including 304) may carry response headers on stdout.
      return { stdout: typeof error.stdout === 'string' ? error.stdout : '', stderr: 'Command failed', exitCode: 1,
        isStdoutTruncated: error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }
    }
  }
}
