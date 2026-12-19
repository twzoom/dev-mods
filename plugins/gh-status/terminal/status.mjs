import { executable } from './executable.mjs'
import { bindPane } from './pane.mjs'
import {
  connect,
  route
} from './send.mjs'
import {
  execFile,
  execFileSync,
  spawn
} from 'node:child_process'
import {
  promisify
} from 'node:util'
import {
  fileURLToPath
} from 'node:url'
import {
  writeSync
} from 'node:fs'
import {
  createInterface
} from 'node:readline'
import {
  coding, optionsFor, tierText,
  DEFAULTS,
  failedIssue,
  fetchSnapshot,
  workState,
  sortedRows,
  PR_ROWS_DRAWN,
  mergeArgv,
  mergeStatus,
  mergeFirst,
  ago,
  runTiming,
  EMPTY,
  fillTemplate
} from '../hooks/gh.ts'
const root = process.cwd()
let repo
const runFile = promisify(execFile)
const env = {
  ...process.env,
  GH_PROMPT_DISABLED: '1'
}
delete env.GH_REPO
async function run([cmd, ...args]) {
  const {
    stdout,
    stderr
  } = await runFile(executable(cmd), args, {
    cwd: root,
    env,
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 8388608
  })
  if (args[0] === 'repo') {
    const {
      nameWithOwner,
      url
    } = JSON.parse(stdout)
    if (!/^[\w.-]+\/[\w.-]+$/.test(nameWithOwner) || url !== 'https://github.com/' + nameWithOwner || (repo && repo !== nameWithOwner)) throw Error('Unexpected repository')
    repo = nameWithOwner
  }
  return {
    stdout,
    stderr,
    exitCode: 0
  }
}
const sample = process.argv.includes('--sample'),
  test = process.argv.includes('--test')
const out = process.stdout,
  watch = process.argv.includes('--watch') && out.isTTY
const esc = '\x1b[',
  reset = esc + '0m',
  dim = '38;5;246',
  blue = '38;5;69',
  cyan = '1;30;48;2;51;199;216',
  pink = '1;97;48;2;174;0;155'
const clean = s => String(s).replace(/[\p{Cc}\p{Cf}]/gu, ' ')
const closed = new Set()
const recent = new Set()
let snap, busy = false,
  stale = false,
  note = '',
  entry = '',
  search = false,
  query = '',
  scroll = 0,
  visible = [],
  prev = [],
  ready = false,
  due = 0

function sampleData() {
  const issues = [42, 39].map((number, i) => ({
    number,
    title: i ? 'Fix keyboard navigation' : 'Preserve filters on reload',
    labels: [i ? 'bug' : 'enhancement'],
    assignees: [],
    status: '',
    url: 'https://github.com/example/orchard/issues/' + number
  }))
  return {
    ...EMPTY,
    repo: 'example/orchard',
    branch: 'main',
    prs: [{ number: 40, title: 'Improve navigation', checks: 'pending', mergeState: 'CLEAN', labels: [], closes: [] }],
    branches: ['issue/39-fix'],
    issues,
    open: issues
  }
}
async function refresh(q = query) {
  if (busy) return
  confirming = undefined
  busy = true;
  draw()
  try {
    const next = sample ? sampleData() : await fetchSnapshot(run, Date.now(), {
      pane: watch ? { previous: snap?.cleanup ?? [] } : undefined,
      query: q
    })
    if (next.error || !next.repo) throw Error()
    if (query !== q) scroll = 0
    query = q;
    snap = next;
    snap.fetchedAt = Date.now();
    stale = false
  } catch {
    stale = true
  }
  busy = false
  due = Date.now() + (snap?.runs.some(r => r.state === 'pending') || snap?.prs.some(p => p.mergeState === 'UNKNOWN') ? 15000 : DEFAULTS.refreshSeconds * 1000)
  draw()
}
let target = process.argv.find(a => a.startsWith('--thread='))?.slice(9)
const cli = process.argv.find(a => a.startsWith('--cli='))?.slice(6) || null
let direct = Boolean(target && watch && !sample && !test)
let copied, clearFeedback, fallback, pendingSend
let lastSend = 0

function switchChat(id) {
  target = id
  direct = Boolean(id && watch && !sample && !test)
  choiceMenu = undefined
  pendingSend = undefined
  lastSend = 0
  clearTimeout(clearFeedback)
  copied = fallback = undefined
  entry = ''
  search = false
  notify(id ? 'Chat switched · ' + id.slice(-6) : 'Waiting for Codex · Copy prompt')
}

async function deliver(action, i, threadId, stillBound) {
  if (!Number.isSafeInteger(i.number) || i.number <= 0 || snap.repo !== repo) throw Error('Invalid project or issue')
  const issue = {
    number: i.number,
    url: 'https://github.com/' + snap.repo + '/issues/' + i.number
  }
  const text = prompt(action, issue)
  await run(['gh', 'repo', 'view', '--json', 'nameWithOwner,url'])
  await connect(cli || executable('codex'), rpc => route(rpc, threadId, root, text, stillBound))
}

let choiceMenu
async function selectLaunch(action, i, selection) {
  if (busy || stale || pendingSend || !snap || repo !== snap.repo) return notify('Refresh before launching')
  const destination = { threadId: target }
  pendingSend = destination
  choiceMenu = fallback = undefined
  clearTimeout(clearFeedback)
  notify('Checking #' + i.number + '…')
  try {
    const p = await coding(run, repo, i.number, 'codex', selection)
    if (pendingSend !== destination) return
    if (selection) return notify(p.message?.includes('Status was not set:') ? p.message : p.assessment ? 'Check the assessment, then preview again.' : 'Check the new Codex terminal for verification of #' + i.number)
    choiceMenu = { action, i, p }
    scroll = 0
    notify(action + ' #' + i.number + ' in new terminal · ' + (p.status === 'changed' ? 'Reassess, then preview again' : p.ready ? 'Once overrides this launch' : p.status + ' · choose once or edit labels'))
  } catch {
    if (pendingSend === destination) notify('Unconfirmed · check terminal, refresh and verify py-flow 0.24+ and Codex CLI')
  } finally {
    if (pendingSend === destination) pendingSend = undefined
  }
}

function submit(action, i) {
  if (action !== 'Plan' && !sample && !test) return selectLaunch(action, i)
  if (!direct) return copy(action, i)
  return send(action, i, deliver)
}

async function send(action, i, deliverPrompt) {
  if (pendingSend || Date.now() - lastSend < 1500) return
  if (stale) return notify('Stale data · refresh before sending')
  clearTimeout(clearFeedback)
  copied = undefined;
  fallback = undefined
  const destination = { threadId: target }
  pendingSend = destination
  const stillBound = () => pendingSend === destination
  const label = action + ' #' + i.number
  notify('Sending ' + label + '…')
  try {
    await deliverPrompt(action, i, destination.threadId, stillBound)
    if (!stillBound()) return
    copied = {
      action,
      number: i.number,
      verb: 'sent'
    }
    notify('✓ Sent ' + label + ' to the bound chat')
  } catch (error) {
    if (!stillBound()) return
    fallback = {
      action,
      i
    }
    const why = /^(Chat |Project |Delivery |Codex |Local )/.test(error.message) ? error.message : 'Check repository and Codex connection'
    notify(why + ' · ' + label)
  } finally {
    if (stillBound()) {
      pendingSend = undefined
      lastSend = Date.now()
      expireFeedback()
    }
  }
}

function notify(text) {
  note = text;
  draw()
}

function prompt(action, i) {
  const ref = snap.repo + '#' + i.number
  if (sample && !test) return 'Routing test only. Reply with "' + action + ' ' + ref + '". Do not use tools or change anything.'
  const template = DEFAULTS[action.toLowerCase() + 'Prompt']
  return 'Verify the checkout matches ' + snap.repo + ' and stop on mismatch. ' + fillTemplate(template, {
    ...i,
    repo: snap.repo
  }) + (action === 'Plan' ? ' Do not edit files or change issue status.' : '')
}

function copy(action, i) {
  fallback = undefined
  copied = undefined
  clearTimeout(clearFeedback)
  if (stale) return notify('Refresh before copying a prompt.')
  const text = prompt(action, i)
  if (!test) {
    try {
      execFileSync(executable('clip'), [], {
        input: text
      })
    } catch {
      return notify('Clipboard unavailable.')
    }
  }
  copied = {
    action,
    number: i.number,
    verb: 'copied'
  }
  notify(test ? text : '✓ Copied ' + action + ' #' + i.number + ' · Click chat → Ctrl+V → Enter')
  expireFeedback()
}

function expireFeedback() {
  clearFeedback = setTimeout(() => {
    copied = fallback = undefined
    notify('')
  }, 15000)
  clearFeedback.unref()
}

function link(path) {
  if (sample) return notify('Sample only')
  execFile(executable('rundll32'), ['url.dll,FileProtocolHandler', 'https://github.com/' + snap.repo + '/' + path], {
    windowsHide: true
  }, err => {
    if (err) notify('Could not open link')
  })
}

let confirming
async function confirmMerge(pr) {
  if (busy || stale || confirming !== pr) return
  confirming = undefined
  if (sample || test) return notify('Sample only')
  busy = true
  notify('Merging #' + pr.number + '…')
  const scope = ['--repo', 'github.com/' + snap.repo]
  let failure
  try {
    await run([...mergeArgv(pr.number, 'squash', true), ...scope, '--match-head-commit', pr.head])
  } catch (error) {
    failure = clean(error.stderr?.trim().split('\n')[0] || 'Check GitHub')
  }
  // Branch cleanup can fail after GitHub accepts the merge.
  try {
    const result = await run(['gh', 'pr', 'view', String(pr.number), ...scope, '--json', 'state', '--jq', '.state'])
    note = result.stdout.trim() === 'MERGED' ? 'Merged #' + pr.number
      : '#' + pr.number + ' · ' + (failure || 'Merge pending · check GitHub')
  } catch {
    note = 'Could not verify #' + pr.number + ' · check GitHub'
  }
  busy = false
  await refresh()
}

function build() {
  const rows = []

  function line(...segments) {
    let x = 0
    const hits = []
    const text = segments.map(seg => {
      const [raw, style, fn] = Array.isArray(seg) ? seg : [seg]
      const s = clean(raw)
      if (fn) hits.push({
        start: x,
        end: x + s.length,
        fn
      })
      x += s.length
      return style ? esc + style + 'm' + s + reset : s
    }).join('')
    rows.push({
      text,
      hits
    })
  }

  function section(name, items, empty, render, filter = false) {
    line([(closed.has(name) ? '▸ ' : '▾ ') + name + ' (' + items.length + ')', '1', () => {
      if (closed.has(name)) closed.delete(name);
      else closed.add(name)
      draw()
    }])
    if (closed.has(name)) return
    if (name !== 'CI') {
      line([recent.has(name) ? 'Most recent' : 'Lowest number', blue, () => {
        if (recent.has(name)) recent.delete(name)
        else recent.add(name)
        draw()
      }])
      items = sortedRows(items, recent.has(name))
    }
    if (filter) line([search ? '/ ' + entry + '▏' : query ? 'Search: ' + query : 'Search all open issues', search ? '96' : dim, () => {
      search = true;
      entry = query;
      draw()
    }], query ? ['  Clear', blue, () => refresh('')] : '')
    if (!items.length) line(['  ' + empty, dim])
    const shown = name === 'Pull requests' ? items.slice(0, PR_ROWS_DRAWN) : items
    shown.forEach(render)
    if (shown.length < items.length) line(['  ' + (items.length - shown.length) + ' more not drawn', dim])
  }
  if (snap) {
    const s = snap
    line([(sample ? 'Sample · ' : '') + s.repo, '1;97'])
    line([s.branch + (s.ahead ? ' ↑' + s.ahead : '') + (s.behind ? ' ↓' + s.behind : '') + (s.dirty ? ' ~' + s.dirty : '') + ' · ' + ago(new Date(s.fetchedAt).toISOString(), Date.now()) + ' ago', dim])
  }
  line([busy ? '↻ Refreshing…' : '↻ Refresh', '37', () => refresh()], stale ? ['  Refresh failed · ' + (snap ? 'stale data' : 'check gh auth status'), '93'] : '')
  if (!snap) return rows
  const hint = !sample ? 'Work / Resume · new terminal · Plan ' + (direct ? 'to chat' : 'copies') : direct ? 'Send to Codex · ' + target.slice(-6) + ' · idle chat only' : 'Copy prompt · Paste in chat with Ctrl+V'
  line(fallback ? ['Copy prompt  ', blue, () => copy(fallback.action, fallback.i)] : '', note ? [note, copied ? '1;92' : '93'] : [hint, dim])
  if (choiceMenu) {
    const { action, i, p } = choiceMenu
    optionsFor(p).forEach((label, choice) => line([label, cyan, () => selectLaunch(action, i,
      { action: action.toLowerCase(), key:p.key, choice })]))
    line(['Cancel', blue, () => { choiceMenu = undefined; notify('') }])
  }
  const mark = {
      pass: '✓',
      fail: '✕',
      pending: '●',
      none: '–'
    },
    color = {
      pass: '92',
      fail: '91',
      pending: '93',
      none: dim
    }
  for (const result of snap.cleanup ?? []) line(result)
  section('CI', snap.runs, 'no runs', r => {
    line([mark[r.state] + ' ' + r.workflow, color[r.state], () => link('actions/runs/' + r.id)], [' ' + r.branch, dim])
    const timing = runTiming(r, Date.now())
    for (const part of timing.length > paneColumns ? timing.split(' · ') : [timing]) line([part, dim])
  })
  section('Pull requests', snap.prs, 'none open', p => {
    const state = mergeStatus(p)
    const canMerge = !busy && !stale && state.state !== 'blocked' && (sample || /^[a-f0-9]{40}$/.test(p.head))
    line(canMerge ? ['Merge', cyan, () => { confirming = p; draw() }] : '', canMerge ? ' ' : '',
      ['Link', blue, () => link('pull/' + p.number)], [' ' + mark[p.checks], color[p.checks]], ' #' + p.number + ' ' + (snap.branch === p.branch ? '◀ ' : '') + p.title)
    const failed = failedIssue(p, snap)
    if (p.failures?.length) line(failed ? ['Work ', cyan, () => submit('Resume', failed)] : '', [p.failures.join(', '), '91'])
    if (confirming === p && canMerge) {
      line(['  Squash #' + p.number + ' and delete branch?', '93'])
      if (state.reasons.length) line([state.reasons.join(' · '), '93'])
      line(['Cancel', blue, () => { confirming = undefined; draw() }], '  ',
        [state.reasons.length ? 'Merge anyway' : 'Confirm merge', pink, () => confirmMerge(p)])
    }
    line(['  ' + [state.state, ...state.reasons, ...mergeFirst(p.labels)].join(' · '), dim])
  })

  function issue(i) {
    const {
      inWork,
      notes
    } = workState(i, snap)
    const go = inWork ? 'Resume' : 'Work'
    const badge = copied?.number === i.number ? [' ✓ ' + copied.action + ' ' + copied.verb, '1;92'] : ''
    line([go, cyan, () => submit(go, i)], ' ', ['Plan', pink, () => submit('Plan', i)], ' ', ['Link', blue, () => link('issues/' + i.number)], badge, ' #' + i.number + ' ' + i.title)
    const tags = [tierText(i), ...mergeFirst(i.labels), i.milestone && '⚑ ' + i.milestone].filter(Boolean)
    if (tags.length || notes.length) line(['  ' + tags.join(' · '), dim], [(tags.length && notes.length ? ' · ' : '') + notes.join(' · '), '96'])
  }
  section('In work', snap.open.filter(i => workState(i, snap).inWork), 'nothing in work', issue)
  section('Issues', snap.issues.filter(i => query || !workState(i, snap).inWork), 'none open', issue, true)
  return rows
}
let paneRows = out.rows || 40, paneColumns = out.columns || 80

function draw() {
  if (!ready) return
  const rows = build()
  const height = Math.max(1, paneRows - 2)
  scroll = Math.min(Math.max(0, scroll), Math.max(0, rows.length - height))
  visible = rows.slice(scroll, scroll + height)
  const lines = Array.from({
    length: height
  }, (_, i) => visible[i]?.text || '')
  lines.push(esc + '96m' + (entry && !search ? '> ' + clean(entry) : note) + reset, esc + dim + 'm' + (rows.length > height ? '↕ ' + (scroll + 1) + '/' + rows.length + '  ' : '') + (sample ? 'Click to copy' : 'Click to preview') + ' · / search · Enter refresh · q quit' + reset)
  let patch = ''
  lines.forEach((line, i) => {
    if (line !== prev[i]) patch += esc + (i + 1) + ';1H' + line + reset + esc + 'K'
  })
  prev = lines
  if (patch) out.write(patch)
}

function event([kind, x, y]) {
  if ((kind === 'ready' || kind === 'resize') && Number.isInteger(y) && y > 0) {
    paneRows = y
    paneColumns = x
    prev = []
    if (ready) out.write(esc + '2J' + esc + 'H')
  }
  if (kind === 'ready') {
    ready = true
    out.write(esc + '?1049h' + esc + '?25l' + esc + '?7l')
    refresh()
    return
  }
  if (kind === 'click') return visible[y]?.hits.find(h => x >= h.start && x < h.end)?.fn()
  if (kind === 'scroll') scroll += x
  if (kind === 'resize') prev = []
  if (kind === 'key') {
    if (y === '\x03' || (!search && !entry && y === 'q')) process.exit()
    if (x === 27) {
      choiceMenu = undefined
      confirming = undefined
      search = false;
      entry = '';
      note = ''
    } else if (x === 38 || x === 40) scroll += x === 38 ? -1 : 1
    else if (x === 33 || x === 34) scroll += x === 33 ? -10 : 10
    else if (x === 8) entry = entry.slice(0, -1)
    else if (x === 13) {
      if (search) {
        if (busy) return notify('Wait for refresh');
        search = false;
        refresh(entry.trim())
      } else if (!entry) refresh()
      else {
        const m = /^([wpr])\s*#?(\d+)$/i.exec(entry.trim())
        const i = m && snap?.open.find(i => i.number === Number(m[2]))
        if (i) submit({
          w: 'Work',
          p: 'Plan',
          r: 'Resume'
        } [m[1].toLowerCase()], i)
        else note = 'Use w 42, p 42 or r 42'
      }
      entry = ''
    } else if (y === '/' && !search) {
      search = true;
      entry = query;
      scroll = 0;
      closed.delete('Issues')
    } else if (y >= ' ' && entry.length < 160) entry += y
  }
  draw()
}
if (watch) {
  if (process.platform !== 'win32') throw Error('Interactive mode needs Windows Terminal')
  const session = process.argv.find(a => a.startsWith('--session='))?.slice(10)
  if (direct || (session && !sample && !test)) {
    await bindPane(session, root, target, switchChat)
  }
  const owner = process.argv.find(a => a.startsWith('--owner='))?.slice(8)
  const input = fileURLToPath(new URL('./input.py', import.meta.url))
  const args = ['run', '--no-project', '--python', '>=3.14', 'python', '-u', input, String(process.pid)]
  if (owner) args.push(owner)
  const child = spawn(executable('uv'), args, {
    stdio: ['inherit', 'pipe', 'inherit'],
    windowsHide: false
  })
  process.on('exit', () => {
    if (ready) writeSync(1, reset + esc + '?7h' + esc + '?25h' + esc + '?1049l')
  })
  child.on('error', () => {
    console.error('Install uv to enable terminal input.');
    process.exit(1)
  })
  child.on('exit', code => process.exit(code ?? 1))
  createInterface({
    input: child.stdout
  }).on('line', line => event(JSON.parse(line)))
  out.on('resize', () => {
    paneColumns = out.columns || paneColumns
    prev = [];
    draw()
  })
  setInterval(() => {
    if (!ready) return
    if (Date.now() >= due && !busy) refresh();
    else draw()
  }, 1000)
}
if (!watch) {
  await refresh()
  visible = build()
  const plain = r => r.text.replace(/\x1b\[[0-9;]*m/g, '')
  console.log(visible.map(plain).join('\n'))
  if (stale) process.exitCode = 1
  if (test && sample) {
    const {
      default: assert
    } = await import('node:assert/strict')
    event(['resize', 95, 12]);
    assert.equal(paneRows, 12)
    event(['resize', 95, 64]);
    assert.equal(paneRows, 64)
    const at = new Date(Date.now() - 1200000).toISOString()
    snap.runs = [
      { id: 1, workflow: 'Long workflow name', branch: 'main', state: 'pass', status: 'completed', startedAt: at, updatedAt: new Date(Date.parse(at) + 252000).toISOString() },
      { id: 2, workflow: 'Tests', branch: 'main', state: 'pending', status: 'in_progress', startedAt: at },
      { id: 3, workflow: 'Lint', branch: 'main', state: 'pending', status: 'queued' },
      { id: 4, workflow: 'Unknown', branch: 'main', state: 'pending' },
    ]
    event(['resize', 24, 64])
    const narrow = build().map(plain)
    assert(narrow.includes('started 20m ago'))
    assert(narrow.includes('ran 4m 12s'))
    assert(narrow.some(row => row.startsWith('running 20m')))
    assert(narrow.includes('queued'))
    assert(narrow.includes('timing unknown'))
    snap.runs = []
    event(['resize', 95, 64])
    const prRow = visible.findIndex(r => plain(r).startsWith('Merge Link '))
    assert(prRow >= 0)
    event(['click', 1, prRow])
    visible = build()
    assert.match(plain(visible[prRow + 1]), /Squash #40 and delete branch/)
    assert.match(plain(visible[prRow + 2]), /checks running/)
    assert.match(plain(visible[prRow + 3]), /Merge anyway/)
    event(['click', 1, prRow + 3])
    assert.equal(confirming, undefined)
    event(['click', 1, prRow])
    await event(['click', 9, prRow + 3])
    assert.equal(note, 'Sample only')
    snap.prs[0].isDraft = true
    assert.match(plain(build()[prRow]), /^Link /)
    visible = build()
    const row = visible.findIndex(r => plain(r).startsWith('Work Plan Link '))
    event(['click', 1, row]);
    assert.match(note, /^Verify the checkout matches example\/orchard and stop on mismatch\. Work GitHub issue #42: https:\/\/github.com\/example\/orchard\/issues\/42$/)
    assert.match(plain(build()[row]), /✓ Work copied/)
    event(['click', 6, row]);
    assert.match(note, /Plan GitHub issue #42: .*Do not edit files or change issue status\.$/)
    assert.match(plain(build()[row]), /✓ Plan copied/)
    event(['click', 3, visible.findIndex(r => plain(r).startsWith('Resume '))]);
    assert.match(note, /Resume GitHub issue #39: /)
    snap.cleanup = ['#39: skipped, unpushed commits']
    assert(build().some(r => plain(r).includes('unpushed commits')))
    Object.assign(snap.prs[0], { checks:'fail', failures:['lint'], branch:'issue/39-fix' })
    visible = build()
    event(['click', 1, visible.findIndex(r => plain(r).startsWith('Work lint'))])
    assert.match(note, /Resume GitHub issue #39: /)
    event(['key', 87, 'w'])
    switchChat('abcdef')
    assert.equal(entry, '')
    assert.equal(copied, undefined)
    assert.match(note, /Chat switched.*abcdef/)
    for (const failed of [false, true]) {
      const pending = send('Work', snap.open[0], async () => {
        if (failed) throw Error('Delivery unconfirmed')
      })
      switchChat('123456')
      await pending
      assert.equal(copied, undefined)
      assert.equal(fallback, undefined)
      assert.match(note, /Chat switched.*123456/)
    }
    event(['click', 1, visible.findIndex(r => plain(r).includes('Issues ('))]);
    assert(closed.has('Issues'))
    closed.delete('Issues')
    snap.issues.push({ ...snap.issues[0], number: 45, updatedAt: '2026-12-17T00:00:00Z' })
    visible = build()
    const issueHeading = visible.findIndex(r => plain(r).includes('Issues ('))
    const issueRows = () => build().map(plain).filter(r => r.startsWith('Work Plan Link '))
    assert.match(issueRows()[0], /#42/)
    event(['click', 1, issueHeading + 1])
    assert.match(issueRows()[0], /#45/)
    assert.equal(recent.has('In work'), false)
    visible = build()
    event(['click', 1, visible.findIndex(r => plain(r).startsWith('Work Plan Link ') && plain(r).includes('#45'))])
    assert.match(note, /GitHub issue #45:/)
    console.log('Mouse action tests passed')
  }
}
