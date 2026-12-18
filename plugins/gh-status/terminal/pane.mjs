import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createConnection, createServer } from 'node:net'
import { isAbsolute, join, resolve, toNamespacedPath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { executable } from './executable.mjs'

const valid = id => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id)

function pipe(id, session) {
  if (!valid(id)) throw Error('Expected a Codex thread ID')
  return String.raw`\\.\pipe\gh-status-${session ?? 'manual'}-${id}`
}

function listen(name, handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler)
    server.once('error', reject)
    server.listen(name, () => resolve(server))
  })
}

export function claim(id, session) {
  return listen(pipe(id, session), socket => socket.destroy())
}

// The split pane has its own WT_SESSION. Use the original pane's ID across clears.
export function directoryKey(cwd) {
  const path = resolve(cwd)
  return process.platform === 'win32' ? toNamespacedPath(path).toLowerCase() : path
}

function binding(session, cwd) {
  const key = createHash('sha256').update(JSON.stringify([session, directoryKey(cwd)])).digest('hex')
  return String.raw`\\.\pipe\gh-status-terminal-${key}`
}

export async function bindPane(session, cwd, threadId, change) {
  let current = threadId ? await claim(threadId, session) : undefined
  let listener
  try {
    if (session) listener = await listen(binding(session, cwd), receive)
  } catch (error) {
    current?.close()
    throw error
  }

  return () => {
    listener?.close()
    current?.close()
  }

  function receive(socket) {
    let id = ''
    socket.setTimeout(2000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.on('data', function readId(chunk) {
      id += chunk
      if (id === 'detach') {
        socket.off('data', readId)
        current?.close()
        current = undefined
        change(undefined)
        return socket.end('ok')
      }
      if (id.length < 36) return
      if (!valid(id)) return socket.destroy()
      socket.off('data', readId)
      claim(id, session).then(next => {
        current?.close()
        current = next
        change(id)
        socket.end('ok')
      }, () => socket.destroy())
    })
  }
}

function rebind(session, event) {
  return new Promise(resolve => {
    const socket = createConnection(binding(session, event.cwd))
    socket.setTimeout(2000, () => socket.destroy())
    socket.once('connect', () => socket.write(event.session_id ?? 'detach'))
    socket.once('data', () => resolve(true))
    socket.once('error', () => socket.destroy())
    socket.once('close', () => resolve(false))
  })
}

function running(id, session) {
  return new Promise(resolve => {
    const socket = createConnection(pipe(id, session))
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

export function eligible(event, env) {
  return event.hook_event_name === 'SessionStart' && ['startup', 'resume', 'clear'].includes(event.source) &&
    valid(event.session_id) && isAbsolute(event.cwd || '') && !event.cwd.includes(';') &&
    Boolean(env.WT_SESSION) && !env.GH_STATUS_DISABLE
}

// SessionStart may run via a short-lived command shell. Only follow its own
// ancestry, never another Codex in this directory or a shared app server.
function cliOwner(run) {
  const shell = join(process.env.SystemRoot ?? '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = String.raw`
    $id = ${process.ppid}
    $child = (Get-Process -Id ${process.pid}).StartTime
    for ($i = 0; $i -lt 8; $i++) {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
      if (!$p -or $p.CreationDate -gt $child) { break }
      if ($p.Name -eq 'codex.exe') {
        # Only inspect the subcommand, never words inside an interactive prompt.
        $arg = '(?:"(?:[^"\\]|\\.)*"|[^"\s])+'
        $options = "(?:\s+(?:-c|--config|--enable|--disable)\s+$arg|\s+-$arg)*"
        if ($p.CommandLine -and $p.CommandLine -notmatch ("^\s*$arg$options" + '\s+"?app-server"?(\s|$)')) {
          "$id-$((Get-Process -Id $id).StartTime.ToFileTimeUtc()):$($p.ParentProcessId)"
        }
        break
      }
      $child = $p.CreationDate
      $id = $p.ParentProcessId
    }`
  return run(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 4000 }).trim()
}

const wrapper = env => /^(\d+)-([a-f0-9]{32})$/.exec(env.GH_STATUS_OWNER)

export async function openPane(event, env = process.env, run = execFileSync) {
  if (!eligible(event, env)) return false
  const cli = /^(\d+-\d+):(\d+)$/.exec(cliOwner(run))
  if (!cli) return false
  // Nested invocations can inherit the token. Only the wrapper's direct child owns it.
  const wrapped = wrapper(env)
  return launch(event, env, run, wrapped?.[1] === cli[2] ? wrapped[2] : cli[1])
}

export async function previewPane(cwd = process.cwd(), env = process.env, run = execFileSync) {
  if (!env.WT_SESSION || env.GH_STATUS_DISABLE || !isAbsolute(cwd) || cwd.includes(';')) return false
  const token = wrapper(env)?.[2]
  return token ? launch({ cwd }, env, run, token) : false
}

async function launch(event, env, run, owner) {
  // An existing pane already checked the origin. Switch before a slow or failed git lookup.
  const session = createHash('sha256').update(JSON.stringify([env.WT_SESSION, owner])).digest('hex')
  if (event.session_id && await running(event.session_id, session)) return false
  if (await rebind(session, event)) return true
  const options = {
    cwd: event.cwd,
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore']
  }
  const remote = run(executable('git'), ['remote', 'get-url', 'origin'], options).trim()
  if (!/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[\w.-]+\/[\w.-]+$/i.test(remote)) return false
  const script = fileURLToPath(new URL('./status.mjs', import.meta.url))
  const thread = event.session_id ? ['--thread=' + event.session_id] : []
  run(executable('wt'), ['-w', '0', 'split-pane', '-V', '-s', '0.38', '-d', event.cwd, '--title', 'gh-status', process.execPath, script, '--watch', '--session=' + session, '--owner=' + owner, ...thread, ';', 'move-focus', 'left'], options)
  return true
}
