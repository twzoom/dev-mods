import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'

const server = fileURLToPath(new URL('./server.mjs', import.meta.url))
const call = ['tools/call', { name:'github_panel', arguments:{} }]
function request(args, methods) {
  const input = methods.map(([method, params], id) => JSON.stringify({ jsonrpc:'2.0', id, method, params })).join('\n')
  return execFileSync(process.execPath, [server, ...args], { input, encoding:'utf8' })
    .trim().split('\n').map(line => JSON.parse(line).result)
}
const [listing, resource, sample] = request(['--sample'], [
  ['tools/list'], ['resources/read', { uri:'ui://gh-status/panel.html' }], call,
])
const script = resource.contents[0].text.split('<script>')[1].split('</script>')[0]
const snapshot = sample.structuredContent

test('advertise a thread tab with an MCP App resource', () => {
  const meta = listing.tools[0]._meta
  assert.deepEqual(meta['openai/ui'].entrypoints, [{ type:'thread' }])
  assert.equal(meta.ui.resourceUri, resource.contents[0].uri)
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app')
})

class Element {
  children = []
  append(child) { this.children.push(child) }
  replaceChildren() { this.children = [] }
  select() {}
}

// Exercise the shipped inline script, routing messages through a fake parent window.
async function panel(message = { text:{} }, data = snapshot) {
  const sent = [], nodes = { target:new Element() }
  const parent = { postMessage: msg => sent.push(msg) }
  let receive, tick, period
  const deliver = msg => receive({ source:parent, data:{ jsonrpc:'2.0', ...msg } })
  const update = structuredContent => deliver({ method:'ui/notifications/tool-result', params:{ structuredContent } })
  runInNewContext(script, {
    parent, window:{ addEventListener: (_, fn) => { receive = fn } },
    document:{ createElement: () => new Element(), getElementById: id => nodes[id] ??= new Element() },
    setInterval: (fn, ms) => {
      tick = fn
      period = ms
      return ms
    },
    clearInterval: () => {},
    setTimeout: () => {}, clearTimeout: () => {},
  })
  deliver({ id:sent[0].id, result:{ hostCapabilities:{ message } } })
  await Promise.resolve()
  update(data)
  const click = (row, index) => nodes.feed.children[row === 1 ? 3 : 2].children[2].children[index + 1].onclick()
  return { nodes, sent, deliver, update, click, tick, period }
}

test('show clean and dirty branches without session data', async () => {
  assert.equal('usage' in snapshot, false)
  const { nodes } = await panel()
  assert.match(nodes.branch.textContent, /Clean/)
  const live = await panel(null, { ...snapshot, sample:false, dirty:2 })
  assert.match(live.nodes.branch.textContent, /2 changed/)
})

for (const [action, row, index, number] of [['Work',0,0,42], ['Plan',0,1,42], ['Resume',1,0,39]]) {
  test(action + ' targets the active chat once and ignores clicks while pending', async () => {
    const { nodes, sent, deliver, click } = await panel()
    nodes.target.checked = true
    const done = click(row, index)
    await click(row, index)
    const messages = sent.filter(m => m.method === 'ui/message')
    assert.equal(messages.length, 1)
    const { id, params } = messages[0]
    assert.equal(params._meta['openai/message'].target, 'active')
    assert.equal(params._meta['openai/message'].send, true)
    assert.equal(params.content[0].text, 'Routing test only. Reply with "' + action + ' example/orchard#' + number +
      '". Do not use tools, implement or change issue status.')
    deliver({ id, result:{} })
    await done
    assert.match(nodes.note.textContent, /Submitted/)
  })
}

test('real Plan is read-only and unsupported sending offers copy', async () => {
  const { nodes, sent, click } = await panel(null, { ...snapshot, sample:false })
  await click(0,1)
  assert.equal(sent.filter(m => m.method === 'ui/message').length, 0)
  assert.equal(nodes.fallback.hidden, false)
  assert.match(nodes.prompt.value, /example\/orchard#42\. Plan only\. Do not implement, edit files or change issue status/)
})

test('ambiguous delivery never retries', async () => {
  const { nodes, sent, deliver, click } = await panel()
  nodes.target.checked = true
  const done = click(0,0)
  deliver({ id:sent.at(-1).id, error:{ code:-32603 } })
  await done
  assert.equal(sent.filter(m => m.method === 'ui/message').length, 1)
  assert.equal(nodes.target.checked, false)
  assert.match(nodes.note.textContent, /unconfirmed/)
})

test('first error, empty data, stale refresh and repo mismatch', async () => {
  const { nodes, update } = await panel(null, null)
  assert.match(nodes.warning.textContent, /No data/)
  update(snapshot)
  assert.equal(nodes.feed.children[0].children[1].textContent, 'No recent runs')
  const rows = nodes.feed.children
  update({ ...snapshot, repo:'example/elsewhere' })
  assert.equal(nodes.feed.children, rows)
  assert.match(nodes.warning.textContent, /Stale/)
})

test('reject unpinned projects and invalid resource paths', () => {
  assert.equal(request([], [call])[0].isError, true)
  assert.equal(request(['--sample'], [['resources/read', { uri:'file:///other' }]])[0], undefined)
})

test('refresh retains stale rows but disables sending until reconfirmed', async () => {
  const { nodes, sent, deliver, click } = await panel()
  nodes.target.checked = true
  const done = nodes.refresh.onclick()
  assert.equal(sent.at(-1).method, 'tools/call')
  deliver({ id:sent.at(-1).id, result:{ isError:true } })
  await done
  assert.equal(nodes.target.checked, false)
  await click(0,0)
  assert.equal(nodes.fallback.hidden, false)
  assert.equal(sent.filter(m => m.method === 'ui/message').length, 0)
})

test('poll every 30s without overlap and reconfirm after a branch change', async () => {
  const { nodes, sent, deliver, tick, period, click } = await panel()
  assert.equal(period, 30000)
  nodes.target.checked = true
  const first = tick()
  await tick()
  const calls = sent.filter(m => m.method === 'tools/call')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].params.name, 'github_panel')
  deliver({ id:calls[0].id, result:{ structuredContent:snapshot } })
  await first
  assert.equal(nodes.target.checked, true)
  const second = tick()
  const changed = { ...snapshot, branch:'next', issues:[{ number:17, title:'Refresh me' }] }
  deliver({ id:sent.at(-1).id, result:{ structuredContent:changed } })
  await second
  assert.match(nodes.branch.textContent, /^next /)
  assert.equal(nodes.feed.children[2].children[2].children[0].textContent, '#17 Refresh me')
  assert.equal(nodes.target.checked, false)
  await click(0,0)
  assert.equal(nodes.fallback.hidden, false)
  assert.equal(sent.filter(m => m.method === 'ui/message').length, 0)
})

test('Work on a failing PR resumes the issue', async () => {
  const { nodes, update } = await panel()
  update({ ...snapshot, prs:[{ number:11, failures:['lint'], issue:42 }] })
  const [name, work] = nodes.feed.children[1].children[2].children
  assert.equal(name.textContent, 'lint')
  assert.equal(work.textContent, 'Work')
  await work.onclick()
  assert.match(nodes.prompt.value, /Resume example\/orchard#42/)
})

test('show the cleanup outcome', async () => {
  const { nodes, update } = await panel()
  nodes.feed.children[1].open = false
  update({ ...snapshot, cleanup:['#7: skipped, dirty worktree'] })
  assert.equal(nodes.feed.children[1].open, false)
  assert.match(nodes.feed.children.at(-1).textContent, /dirty worktree/)
})

test('show timing on a separate row for mixed workflow states', async () => {
  const runs = [
    { state: 'pass', workflow: 'Build', branch: 'main', timing: 'started 20m ago · ran 4m 12s' },
    { state: 'pending', workflow: 'Test', branch: 'main', timing: 'started 1m ago · running 1m 2s' },
    { state: 'pending', workflow: 'Lint', branch: 'main', timing: 'queued' },
    { state: 'fail', workflow: 'Unknown', branch: 'main' },
  ]
  const { nodes } = await panel(null, { ...snapshot, runs })
  assert.deepEqual(nodes.feed.children[0].children.slice(1).map(row => row.children[0].textContent),
    [...runs.slice(0, 3).map(run => run.timing), 'timing unknown'])
})

test('sort each list independently, preserve selection on refresh and route the sorted row', async () => {
  const issues = [
    { number: 9, title: 'Recent', updatedAt: '2026-12-17T00:00:00Z' },
    { number: 2, title: 'Older', updatedAt: '2026-12-16T00:00:00Z' },
    { number: 5, title: 'Working', inWork: true },
  ]
  const data = { ...snapshot, issues, prs: [{ number: 12 }, { number: 3 }] }
  const { nodes, update, click } = await panel(null, data)
  const group = index => nodes.feed.children[index]
  const first = () => group(2).children[2].children[0].textContent
  assert.equal(first(), '#2 Older')
  group(2).children[1].onclick()
  assert.equal(first(), '#9 Recent')
  assert.equal(group(1).children[1].textContent, 'Lowest number')
  assert.equal(group(3).children[1].textContent, 'Lowest number')
  update({ ...data, issues: [...issues].reverse() })
  assert.equal(first(), '#9 Recent')
  await click(0, 0)
  assert.match(nodes.prompt.value, /example\/orchard#9/)
})

test('live Work and Resume preview both settings and confirm a one-time choice without sending to an open chat', async () => {
  for (const row of [0,1]) {
    const { nodes, sent, deliver, click } = await panel(null, { ...snapshot, sample:false })
    const preview = click(row,0)
    const query = sent.at(-1)
    assert.equal(query.params.name,'github_coding')
    assert.equal(query.params.arguments.action,row ? 'resume' : 'work')
    deliver({ id:query.id, result:{structuredContent:{key:'a'.repeat(64), options:['Launch · a / medium','Once · b / high'],status:'ready'}} })
    await preview
    assert.match(nodes.launch.children[1].textContent,/b \/ high/)
    const confirm = nodes.launch.children[1].onclick()
    const dispatch = sent.at(-1)
    assert.equal(dispatch.params.arguments.choice,1)
    assert.equal(dispatch.params.arguments.key,'a'.repeat(64))
    const warning = 'Check the new Codex terminal. Status was not set: denied'
    deliver({ id:dispatch.id, result: row ? {structuredContent:{pending:true,message:warning}} : {isError:true} })
    await confirm
    assert.match(nodes.note.textContent,row ? /Status was not set: denied/ : /No confirmation/)
    assert.equal(sent.some(m => m.method === 'ui/message'),false)
  }
})

test('sample server never launches a coding session', () => {
  const [result] = request(['--sample'], [['tools/call',{name:'github_coding',arguments:{number:42,action:'work'}}]])
  assert.equal(result.isError,true)
})
