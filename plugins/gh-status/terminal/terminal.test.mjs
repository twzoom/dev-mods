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
import {
  claim,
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
test('reject a busy thread, another thread and another directory', async () => {
  for (const [threadId, dir, type] of [
      [id, cwd, 'active'],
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
    }, id, cwd, 'Work'), /busy|mismatch/)
  }
})
test('exercise sample clicks, sections and resizing without writing the clipboard', () => {
  const script = fileURLToPath(new URL('./status.mjs', import.meta.url))
  assert.match(execFileSync(process.execPath, [script, '--sample', '--test'], {
    encoding: 'utf8'
  }), /Mouse action tests passed/)
})
