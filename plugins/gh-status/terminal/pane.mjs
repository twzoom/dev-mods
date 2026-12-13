import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createConnection, createServer } from 'node:net'
import { isAbsolute, resolve, toNamespacedPath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { executable } from './executable.mjs'

const valid = id => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id)

function pipe(id) {
  if (!valid(id)) throw Error('Expected a Codex thread ID')
  return String.raw`\\.\pipe\gh-status-${id}`
}

function listen(name, handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler)
    server.once('error', reject)
    server.listen(name, () => resolve(server))
  })
}

export function claim(id) {
  return listen(pipe(id), socket => socket.destroy())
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
  let current = threadId ? await claim(threadId) : undefined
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
      claim(id).then(next => {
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

function running(id) {
  return new Promise(resolve => {
    const socket = createConnection(pipe(id))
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

export async function openPane(event, env = process.env, run = execFileSync) {
  if (!eligible(event, env) || await running(event.session_id)) return false
  return launch(event, env, run)
}

export async function previewPane(cwd = process.cwd(), env = process.env, run = execFileSync) {
  if (!env.WT_SESSION || env.GH_STATUS_DISABLE || !isAbsolute(cwd) || cwd.includes(';')) return false
  return launch({ cwd }, env, run)
}

async function launch(event, env, run) {
  // An existing pane already checked the origin. Switch before a slow or failed git lookup.
  const session = createHash('sha256').update(env.WT_SESSION).digest('hex')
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
  run(executable('wt'), ['-w', '0', 'split-pane', '-V', '-s', '0.38', '-d', event.cwd, '--title', 'gh-status', process.execPath, script, '--watch', '--session=' + session, ...thread, ';', 'move-focus', 'left'], options)
  return true
}
