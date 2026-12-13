import {
  spawn
} from 'node:child_process'
import {
  randomBytes,
  randomUUID,
  createHash
} from 'node:crypto'
import { isAbsolute } from 'node:path'
import { directoryKey } from './pane.mjs'

// A short-lived connection to the local Codex control socket. No listener or remote control.
export async function connect(cli, run) {
  const child = spawn(cli, ['app-server', 'proxy'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore']
  })
  const key = randomBytes(16).toString('base64')
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  let pending, seq = 0,
    buf = Buffer.alloc(0),
    upgraded = false,
    fragments = [],
    total = 0
  const fail = () => {
    pending?.reject(Error('Local Codex connection unavailable'));
    child.kill()
  }
  child.on('error', fail)
  child.once('exit', () => pending?.reject(Error('Codex disconnected')))
  child.stdin.on('error', fail)

  function frame(data, opcode = 1) {
    const n = data.length,
      mask = randomBytes(4)
    if (n > 65535) throw Error('Message too long')
    const header = Buffer.from(n < 126 ? [128 + opcode, 128 + n] : [128 + opcode, 254, n >> 8, n & 255])
    for (let i = 0; i < n; i++) data[i] ^= mask[i % 4]
    child.stdin.write(Buffer.concat([header, mask, data]))
  }

  function wait(id) {
    return new Promise((resolve, reject) => {
      pending = {
        id,
        resolve,
        reject
      }
    })
  }

  function rpc(method, params) {
    const id = ++seq,
      result = wait(id)
    frame(Buffer.from(JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params
    })))
    return result
  }

  function receive(chunk) {
    buf = Buffer.concat([buf, chunk])
    if (!upgraded) {
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) return
      const header = buf.toString('ascii', 0, end)
      if (!header.startsWith('HTTP/1.1 101 ') || header.match(/^sec-websocket-accept: *([^\r\n]+)/im)?.[1] !== accept) return fail()
      buf = buf.subarray(end + 4)
      upgraded = true
      pending.resolve()
    }
    while (buf.length >= 2) {
      let n = buf[1] & 127,
        h = 2
      if (n === 126) {
        if (buf.length < 4) return;
        n = buf.readUInt16BE(2);
        h = 4
      }
      if (n === 127) {
        if (buf.length < 10) return;
        n = Number(buf.readBigUInt64BE(2));
        h = 10
      }
      if (n + total > 8388608) return fail()
      if (buf.length < n + h) return
      const opcode = buf[0] & 15,
        final = buf[0] & 128,
        body = buf.subarray(h, h + n)
      buf = buf.subarray(h + n)
      if (opcode === 8) return fail()
      if (opcode === 9) {
        frame(Buffer.from(body), 10);
        continue
      }
      if (opcode !== 1 && opcode !== 0) continue
      fragments.push(body);
      total += n
      if (!final) continue
      const msg = JSON.parse(Buffer.concat(fragments))
      fragments = [];
      total = 0
      if (msg.method || msg.id !== pending.id) continue
      if (msg.error) pending.reject(Error('Codex rejected request'))
      else pending.resolve(msg.result)
    }
  }
  child.stdout.on('data', chunk => {
    try {
      receive(chunk)
    } catch {
      fail()
    }
  })
  const timer = setTimeout(fail, 10000)
  try {
    const opened = wait(null)
    child.stdin.write('GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n')
    await opened
    await rpc('initialize', {
      clientInfo: {
        name: 'gh_status_local',
        version: '0.1.0'
      }
    })
    frame(Buffer.from(JSON.stringify({
      jsonrpc: '2.0',
      method: 'initialized',
      params: {}
    })))
    return await run(rpc)
  } finally {
    clearTimeout(timer);
    child.kill()
  }
}

export async function route(rpc, threadId, root, text, stillBound = () => true) {
  if (!threadId) throw Error('No bound chat')
  const {
    thread
  } = await rpc('thread/read', {
    threadId,
    includeTurns: false
  })
  if (thread.id !== threadId || !isAbsolute(thread.cwd || '') || directoryKey(root) !== directoryKey(thread.cwd)) throw Error('Project or chat mismatch')
  if (!text) return thread.status.type
  if (!stillBound()) throw Error('Chat changed. Click again.')
  if (thread.status.type === 'notLoaded') throw Error('Chat unloaded. Copy prompt or reopen pane.')
  if (thread.status.type !== 'idle') throw Error(thread.status.type === 'active' ? 'Chat busy' : 'Chat unavailable')
  try {
    const result = await rpc('turn/start', {
      threadId,
      clientUserMessageId: randomUUID(),
      input: [{
        type: 'text',
        text,
        text_elements: []
      }]
    })
    if (!result?.turn?.id || ['failed', 'interrupted'].includes(result.turn.status)) throw Error()
    return result.turn.id
  } catch {
    throw Error('Delivery unconfirmed. Check chat before retrying.')
  }
}
