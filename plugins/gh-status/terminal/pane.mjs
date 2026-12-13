import { executable } from './executable.mjs'
import {
  createConnection,
  createServer
} from 'node:net'
import {
  execFileSync
} from 'node:child_process'
import {
  fileURLToPath
} from 'node:url'
import {
  isAbsolute
} from 'node:path'

const valid = id => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id)

function pipe(id) {
  if (!valid(id)) throw Error('Expected a Codex thread ID')
  return String.raw`\\.\pipe\gh-status-${id}`
}

// The pipe has no commands or data. Windows releases the name on exit.
export function claim(id) {
  return new Promise((resolve, reject) => {
    const server = createServer(socket => socket.destroy())
    server.once('error', reject)
    server.listen(pipe(id), () => resolve(server))
  })
}

function running(id) {
  return new Promise(resolve => {
    const socket = createConnection(pipe(id))
    socket.once('connect', () => {
      socket.destroy();
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}
export function eligible(event, env) {
  return event.hook_event_name === 'SessionStart' && ['startup', 'resume'].includes(event.source) &&
    valid(event.session_id) && isAbsolute(event.cwd || '') && !event.cwd.includes(';') &&
    Boolean(env.WT_SESSION) && !env.GH_STATUS_DISABLE
}
export async function openPane(event, env = process.env, run = execFileSync) {
  if (!eligible(event, env) || await running(event.session_id)) return false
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
  run(executable('wt'), ['-w', '0', 'split-pane', '-V', '-s', '0.38', '-d', event.cwd, '--title', 'gh-status', process.execPath, script, '--watch', '--thread=' + event.session_id, ';', 'move-focus', 'left'], options)
  return true
}
