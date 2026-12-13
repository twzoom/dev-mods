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
  setAttribute(key, value) { this[key] = value }
  append(child) { this.children.push(child) }
  replaceChildren() { this.children = [] }
  select() {}
}

// Exercise the shipped inline script, routing messages through a fake parent window.
async function panel(message = { text:{} }, data = snapshot) {
  const sent = [], nodes = { target:new Element() }
  const parent = { postMessage: msg => sent.push(msg) }
  let receive, tick, period, localTick, now = Date.now()
  const deliver = msg => receive({ source:parent, data:{ jsonrpc:'2.0', ...msg } })
  const update = structuredContent => deliver({ method:'ui/notifications/tool-result', params:{ structuredContent } })
  runInNewContext(script, {
    parent, window:{ addEventListener: (_, fn) => { receive = fn } },
    document:{ createElement: () => new Element(), getElementById: id => nodes[id] ??= new Element() },
    Date: class extends Date { static now() { return now } },
    setInterval: (fn, ms) => {
      if (ms === 1000) localTick = fn
      else { tick = fn; period = ms }
      return ms
    },
    clearInterval: ms => { if (ms === 1000) localTick = undefined },
    setTimeout: () => {}, clearTimeout: () => {},
  })
  deliver({ id:sent[0].id, result:{ hostCapabilities:{ message } } })
  await Promise.resolve()
  update(data)
  const click = (row, index) => nodes.feed.children[2].children[row + 1].children[index + 1].onclick()
  const advance = seconds => { now += seconds * 1000; localTick?.() }
  return { nodes, sent, deliver, update, click, tick, period, advance, now:Math.floor(now / 1000) }
}

test('sample labels used percentages and hides unverified live metrics', async () => {
  const { nodes } = await panel()
  const [info, short, long] = nodes.usage.children
  assert.equal(info.textContent, 'GPT-5 · Context 38% used')
  assert.equal(short.textContent, '5h')
  assert.equal(short.children[0].value, 42)
  assert.equal(short.children[1].textContent, '42% used')
  assert.equal(long.textContent, '7d')
  assert.equal(long.children[1].textContent, '71% used')
  assert.match(nodes.branch.textContent, /Clean/)
  const live = await panel(null, { ...snapshot, sample:false, dirty:2 })
  assert.equal(live.nodes.usage.children.length, 0)
  assert.match(live.nodes.branch.textContent, /2 changed/)
})

test('real durations, local ticks, full and expired windows without prompts', async () => {
  const { nodes, sent, advance, now, update } = await panel()
  const primary = { windowDurationMins:15, usedPercent:100, resetsAt:now + 61 }
  const secondary = { windowDurationMins:60, usedPercent:0 }
  update({ ...snapshot, usage:{ rateLimits:{ primary, secondary } } })
  const rows = () => nodes.usage.children
  assert.equal(rows()[0].textContent, '15m')
  assert.equal(rows()[0].children[0].value, 100)
  assert.equal(rows()[0].children[2].textContent, 'Reset 1m 1s')
  const count = sent.length
  advance(60)
  assert.equal(rows()[0].children[2].textContent, 'Reset 1s')
  advance(1)
  assert.equal(rows().length, 1)
  assert.equal(rows()[0].children[1].textContent, '0% used')
  assert.equal(rows()[0].children.length, 2)
  assert.equal(sent.length, count)
})

test('stale usage clears on missing values and project mismatch', async () => {
  const { nodes, update, advance, deliver } = await panel()
  const rows = () => nodes.usage.children
  advance(66)
  assert.equal(rows().at(-1).textContent, 'Stale usage')
  update(snapshot)
  assert.equal(rows().length, 3)
  update(null)
  assert.equal(rows().at(-1).textContent, 'Stale usage')
  update({ ...snapshot, usage:{ contextUsed:null, rateLimits:{
    primary:{ usedPercent:null, windowDurationMins:300 }, secondary:{ usedPercent:90 },
  } } })
  assert.equal(rows().length, 0)
  update(snapshot)
  update({ ...snapshot, repo:'example/other' })
  advance(1)
  assert.equal(rows().length, 0)
  update(snapshot)
  deliver({ method:'ui/resource-teardown', id:99 })
  advance(70)
  assert.equal(rows().length, 3)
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
  assert.equal(nodes.feed.children[2].children[1].children[0].textContent, '#17 Refresh me')
  assert.equal(nodes.target.checked, false)
  await click(0,0)
  assert.equal(nodes.fallback.hidden, false)
  assert.equal(sent.filter(m => m.method === 'ui/message').length, 0)
})
test('live usage counts down and polling cannot make old observations fresh', async () => {
  const live = { ...snapshot, sample:false }
  const { nodes, update, advance, now } = await panel(null, live)
  live.usage = { observedAt:now, rateLimits:{ primary:{ windowDurationMins:300, usedPercent:55, resetsAt:now+70 } } }
  update(live)
  assert.equal(nodes.usage.children[0].children[1].textContent, '55% used')
  advance(65)
  update(live)
  assert.equal(nodes.usage.children.at(-1).textContent, 'Stale usage')
  advance(5)
  assert.equal(nodes.usage.children.length, 0)
})
