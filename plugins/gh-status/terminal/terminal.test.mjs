import assert from 'node:assert/strict'
import {
  randomUUID
} from 'node:crypto'
import {
  execFileSync
} from 'node:child_process'
import test from 'node:test'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, toNamespacedPath } from 'node:path'
import { coding, optionsFor, tierText, DEFAULTS } from '../hooks/gh.ts'
import {
  claim,
  bindPane,
  previewPane,
  openPane as hook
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
const token = randomUUID().replaceAll('-', '')
const env = {
  WT_SESSION: 'test',
  GH_STATUS_OWNER: '42-' + token
}
function openPane(event, terminal, run, identity = '345-123456789012345678:42') {
  return hook(event, terminal, (cmd, args) => cmd.endsWith('powershell.exe') ? identity : run(cmd, args))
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
  assert.ok(args.includes('--owner=' + token))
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
test('hook-only panes require a CLI process identity, including creation time', async t => {
  if (process.platform !== 'win32') return t.skip('Windows process discovery')
  const terminal = { WT_SESSION: randomUUID() }
  for (const owner of ['', '345', '345-123456789012345678']) {
    let launch
    const run = (cmd, args) => {
      if (cmd.endsWith('powershell.exe')) return owner + ':42'
      if (args.includes('split-pane')) launch = args
      return 'https://github.com/example/orchard'
    }
    const opened = await hook(event, terminal, run)
    assert.equal(opened, owner.includes('-'))
    if (opened) assert.ok(launch.includes('--owner=' + owner))
    else assert.equal(launch, undefined)
  }
})
test('distinguish the app-server command from words in a CLI prompt', async t => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell')
  for (const [args, expected] of [
    ['--no-daemon "debug app-server startup"', true],
    ['app-server daemon', false],
    ['-c "key=value" app-server', false]
  ]) {
    const opened = await hook(event, env, (cmd, argv, options) => {
      if (!cmd.endsWith('powershell.exe')) return 'https://github.com/example/orchard'
      const fixture = `
        function Get-CimInstance {
          [pscustomobject]@{ Name = 'codex.exe'; CreationDate = [datetime]::MinValue
            ParentProcessId = 42; CommandLine = '"C:\\Program Files\\codex.exe" ${args}' }
        }
      `
      return execFileSync(cmd, [...argv.slice(0, -1), fixture + argv.at(-1)], options)
    })
    assert.equal(opened, expected, args)
  }
})
test('a nested CLI inheriting the wrapper environment owns a separate pane', async t => {
  if (process.platform !== 'win32') return t.skip('Windows named pipe')
  const launches = []
  const run = (_, args) => {
    if (args.includes('split-pane')) launches.push(args)
    return 'https://github.com/example/orchard'
  }
  await openPane(event, env, run)
  const session = launches[0].find(a => a.startsWith('--session=')).slice(10)
  t.after(await bindPane(session, cwd, id, () => assert.fail('Rebound the outer pane')))
  await openPane({ ...event, session_id: randomUUID() }, env, run, '789-999:345')
  assert.ok(launches[0].includes('--owner=' + token))
  assert.ok(launches[1].includes('--owner=789-999'))
  assert.ok(!launches[1].includes('--session=' + session))
})
test('deduplicate a resumed thread only within its owning invocation', async t => {
  if (process.platform !== 'win32') return t.skip('Windows named pipe')
  const resume = { ...event, source: 'resume' }
  const sessions = []
  const run = (_, args) => {
    if (args.includes('split-pane')) sessions.push(args.find(a => a.startsWith('--session=')).slice(10))
    return 'https://github.com/example/orchard'
  }
  assert.equal(await openPane(resume, env, run), true)
  t.after(await bindPane(sessions[0], cwd, id, () => assert.fail()))
  assert.equal(await openPane(resume, env, () => assert.fail()), false)
  const second = { ...env, GH_STATUS_OWNER: '42-' + randomUUID().replaceAll('-', '') }
  assert.equal(await openPane(resume, second, run), true)
  assert.notEqual(sessions[0], sessions[1])
  t.after(await bindPane(sessions[1], cwd, id, () => assert.fail()))
})
test('preview before SessionStart, bind in place and detach on the next launch', async t => {
  if (process.platform !== 'win32') return t.skip('Windows named pipe')
  const terminal = { ...env, WT_SESSION: randomUUID() }
  let session, target
  await previewPane(cwd, terminal, (_, args) => {
    if (args.includes('split-pane')) {
      assert.ok(!args.some(a => a.startsWith('--thread=')))
      assert.ok(args.includes('--owner=' + token))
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
  const terminal = { ...env, WT_SESSION: randomUUID() }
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
    const released = await claim(previous, session)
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
test('shared defaults match every Claude option', () => {
  const manifest = new URL('../.claude-plugin/plugin.json', import.meta.url)
  const { userConfig } = JSON.parse(readFileSync(manifest, 'utf8'))
  assert.deepEqual(DEFAULTS, Object.fromEntries(
    Object.entries(userConfig).map(([key, option]) => [key, option.default])
  ))
})

test('exercise sample actions without a Claude installation or clipboard writes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-status-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const path of ['terminal', 'hooks/gh.ts']) {
    cpSync(new URL('../' + path, import.meta.url), join(dir, path), { recursive: true })
  }
  const script = join(dir, 'terminal', 'status.mjs')
  assert.match(execFileSync(process.execPath, [script, '--sample', '--test'], {
    encoding: 'utf8', env: { ...process.env, CODEX_HOME: join(dir, 'empty') }
  }), /Mouse action tests passed/)
})

test('terminal and desktop use an origin-pinned preview and no prompt fallback on failed delivery', async () => {
  const calls = []
  const preview = {number:42,repo:'example/orchard',host:'codex',ready:false,status:'conflict',key:'e'.repeat(64),
    choices:[{model:'configured',effort:'medium'}]}
  const run = async argv => {
    calls.push(argv.slice(argv.indexOf('coding')))
    return {exitCode:argv.includes('--launch') ? 1 : 0, stdout:JSON.stringify(preview)}
  }
  const p = await coding(run,preview.repo,42,'codex')
  assert.deepEqual(optionsFor(p), ['Once · configured / medium'])
  await assert.rejects(coding(run,preview.repo,42,'codex',{key:p.key,choice:0,action:'resume'}))
  assert.deepEqual(calls[0],['coding','42','--host','codex','--repo',preview.repo])
  assert.ok(calls[1].includes('--expect'))
  assert.equal(calls.length,2)
  await assert.rejects(coding(run,'example/other',42,'codex'))
  const confirm = {key:p.key,choice:0,action:'work'}
  const answer = stdout => async () => ({exitCode:0, stdout})
  assert.deepEqual(await coding(answer('{"pending":true,"message":"Check. Status was not set: denied"}'),preview.repo,42,'codex',confirm),
    {pending:true,assessment:false,message:'Check. Status was not set: denied'})
  assert.deepEqual(await coding(answer('{"pending":true,"assessment":true}'),preview.repo,42,'codex',confirm),
    {pending:true,assessment:true})
  for (const bad of [JSON.stringify(preview), '{"pending":true,"assessment":1}', '{"pending":true,"message":5}'])
    await assert.rejects(coding(answer(bad),preview.repo,42,'codex',confirm))
  await assert.rejects(coding(answer('{"pending":true}'),preview.repo,42,'codex'))
  const hidden = {...confirm,action:'plan',background:true}
  const thread = {cwd:'/orchard',model:'configured',effort:'medium',prompt:'Plan',name:'orchard-42'}
  const started = []
  const record = stdout => async argv => { started.push(argv.slice(argv.indexOf('coding'))); return {exitCode:0, stdout} }
  assert.deepEqual(await coding(record(JSON.stringify({pending:true,thread})),preview.repo,42,'codex',hidden),
    {pending:true,assessment:false,thread})
  assert.deepEqual(started[0].slice(6),['--background','--launch','plan','--choice','0','--expect',p.key,'--context='])
  assert.deepEqual(await coding(record('{"pending":true,"session":"6c509b42"}'),preview.repo,42,'claude',hidden),
    {pending:true,assessment:false,session:'6c509b42'})
  for (const bad of ['{"pending":true}', '{"pending":true,"session":"--all"}'])
    await assert.rejects(coding(answer(bad),preview.repo,42,'claude',hidden))
  await assert.rejects(coding(answer(JSON.stringify({pending:true,thread:{...thread,cwd:''}})),preview.repo,42,'codex',hidden))
  assert.ok(!calls.flat().includes('--background'))
  assert.match(tierText({labels:[]}), /choose tier/)
  assert.match(tierText({labels:['model:balanced+plan']}), /balanced · planner/)
})
