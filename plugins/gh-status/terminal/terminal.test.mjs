import assert from 'node:assert/strict'
import {
  randomUUID
} from 'node:crypto'
import {
  execFileSync
} from 'node:child_process'
import {
  fileURLToPath
} from 'node:url'
import test from 'node:test'
import { toNamespacedPath } from 'node:path'
import {
  claim,
  bindPane,
  previewPane,
  openPane
} from './pane.mjs'
import {
  route
} from './send.mjs'

const cwd = process.cwd(),
  id = randomUUID()
const event = {
  session_id: id,
  cwd,
  source: 'startup',
  hook_event_name: 'SessionStart'
}
const env = {
  WT_SESSION: 'test'
}
test('launch the right pane for this thread and return focus to the left', async () => {
  const calls = []
  const run = (cmd, args) => {
    calls.push([cmd, args]);
    return 'git@github.com:example/orchard.git'
  }
  assert.equal(await openPane(event, env, run), true)
  const [cmd, args] = calls[1]
  assert.match(cmd, /wt(?:\.exe)?$/)
  assert.ok(args.includes('--thread=' + id))
  assert.equal(args[args.indexOf('-d') + 1], cwd)
  assert.deepEqual(args.slice(-3), [';', 'move-focus', 'left'])
})
test('skip other terminals, compact, disabled sessions and non-GitHub origins', async () => {
  for (const [e, v] of [
      [event, {}],
      [event, {
        ...env,
        GH_STATUS_DISABLE: '1'
      }],
      [{
        ...event,
        source: 'compact'
      }, env]
    ]) {
    assert.equal(await openPane(e, v, () => assert.fail()), false)
  }
  assert.equal(await openPane(event, env, () => '/local/repo'), false)
})
test('suppress another pane for the same resumed thread', async t => {
  if (process.platform !== 'win32') return t.skip('Windows named pipe')
  const server = await claim(id)
  try {
    assert.equal(await openPane({
      ...event,
      source: 'resume'
    }, env, () => assert.fail()), false)
  } finally {
    server.close()
  }
})
test('preview before SessionStart, bind in place and detach on the next launch', async t => {
  if (process.platform !== 'win32') return t.skip('Windows named pipe')
  const terminal = { WT_SESSION: randomUUID() }
  let session, target
  await previewPane(cwd, terminal, (_, args) => {
    if (args.includes('split-pane')) {
      assert.ok(!args.some(a => a.startsWith('--thread=')))
      session = args.find(a => a.startsWith('--session=')).slice(10)
    }
    return 'https://github.com/example/orchard'
  })
  assert.ok(session)
  t.after(await bindPane(session, cwd, undefined, next => { target = next }))
  const unexpected = () => assert.fail('Should reuse the preview pane')
  await openPane(event, terminal, unexpected)
  assert.equal(target, id)
  await previewPane(cwd, terminal, unexpected)
  assert.equal(target, undefined)
  await openPane(event, terminal, unexpected)
  assert.equal(target, id)
})
test('clear twice and send Work to the new chat without opening another pane', async t => {
  if (process.platform !== 'win32') return t.skip('Windows named pipe')
  const terminal = { WT_SESSION: randomUUID() }
  const git = () => 'git@github.com:example/orchard.git'
  let session, target = id
  await openPane(event, terminal, (_, args) => {
    if (args.includes('split-pane')) session = args.find(a => a.startsWith('--session=')).slice(10)
    return git()
  })
  const close = await bindPane(session, cwd, id, next => { target = next })
  t.after(close)
  for (const session_id of [randomUUID(), randomUUID()]) {
    const previous = target
    const hookDir = toNamespacedPath(cwd) + '\\'
    await openPane({ ...event, cwd: hookDir, source: 'clear', session_id }, terminal,
      () => assert.fail('Rebinding should not depend on git or launch another pane'))
    assert.equal(target, session_id)
    const released = await claim(previous)
    released.close()
    assert.equal(await openPane({ ...event, session_id }, terminal, () => assert.fail()), false)
    assert.equal(await route(async (method, params) => {
      assert.equal(params.threadId, session_id)
      if (method === 'thread/read') return { thread: { id: session_id, cwd: hookDir, status: { type: 'idle' } } }
      assert.equal(method, 'turn/start')
      return { turn: { id: 'first' } }
    }, target, cwd, 'Work'), 'first')
  }
})
test('stop when the binding changes during thread/read', async () => {
  await assert.rejects(route(async method => {
    assert.equal(method, 'thread/read')
    return { thread: { id, cwd, status: { type: 'idle' } } }
  }, id, cwd, 'Work', () => false), /Chat changed/)
})
test('send once to a matching idle thread, never retry on ambiguous delivery', async () => {
  for (const lost of [false, true]) {
    let calls = 0
    const rpc = async (method, params) => {
      assert.equal(params.threadId, id)
      if (method === 'thread/read') return {
        thread: {
          id,
          cwd,
          status: {
            type: 'idle'
          }
        }
      }
      assert.equal(method, 'turn/start')
      assert.equal(params.input[0].text, 'Plan only')
      calls++
      if (lost) throw Error()
      return {
        turn: {
          id: 'accepted'
        }
      }
    }
    const result = route(rpc, id, cwd, 'Plan only')
    if (lost) await assert.rejects(result, /unconfirmed/)
    else assert.equal(await result, 'accepted')
    assert.equal(calls, 1)
  }
})
test('reject busy or unloaded chats, another thread and another directory', async () => {
  for (const [threadId, dir, type] of [
      [id, cwd, 'active'],
      [id, cwd, 'notLoaded'],
      [randomUUID(), cwd, 'idle'],
      [id, cwd + '/other', 'idle']
    ]) {
    await assert.rejects(route(async method => {
      assert.equal(method, 'thread/read')
      return {
        thread: {
          id: threadId,
          cwd: dir,
          status: {
            type
          }
        }
      }
    }, id, cwd, 'Work'), /busy|unloaded|mismatch/)
  }
})
test('exercise sample clicks, sections and resizing without writing the clipboard', () => {
  const script = fileURLToPath(new URL('./status.mjs', import.meta.url))
  assert.match(execFileSync(process.execPath, [script, '--sample', '--test'], {
    encoding: 'utf8'
  }), /Mouse action tests passed/)
})
