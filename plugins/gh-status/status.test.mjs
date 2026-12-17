import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { cleanupArgv, fetchSnapshot, workState } from './hooks/gh.ts'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

test('launch installed py-flow with spaces', { skip: !process.env.GH_STATUS_TEST_UV }, () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'test cleanup '))
  const plugin = resolve(dir, 'plugins/cache/claude-mods/py-flow/0.20.1')
  const cwd = resolve(dir, 'repo')
  mkdirSync(cwd)
  execFileSync('git', ['init', '-q'], { cwd })
  const [cmd, ...args] = cleanupArgv(7, 'https://github.com/example/repo/pull/8', 'a'.repeat(40))
  const env = { ...process.env, CLAUDE_CONFIG_DIR:dir, CODEX_HOME:dir }
  const invoke = () => execFileSync(cmd, args, { cwd, env, encoding:'utf8' }).trim()
  assert.match(invoke(), /Install py-flow/)
  for (const name of ['bin/pr-flow','.claude-plugin/plugin.json','scripts/pr_flow.py']) {
    mkdirSync(resolve(plugin, name, '..'), {recursive:true})
    writeFileSync(resolve(plugin,name), name.endsWith('.py') ? 'import sys; print(*sys.argv[1:])' : '{"name":"py-flow","version":"0.20.1"}')
  }
  assert.match(invoke(), /^cleanup 7 --merged /)
})
import { repositoryStatus } from './status.mjs'

const repo = 'example/orchard'
const empty = {
  repo: JSON.stringify({ nameWithOwner: repo, url: 'https://github.com/' + repo }),
  status: '## main...origin/main\n', branch: 'main\n', run: '[]', pr: '[]', api: '',
}
function fixture(data, calls = []) {
  return async (_, args, options) => {
    calls.push({ args, options })
    const stdout = data[args[0]]
    if (stdout instanceof Error) throw stdout
    return { stdout, stderr: '', exitCode: 0 }
  }
}

test('checkout selects the repo, empty results are successful', async t => {
  const previous = process.env.GH_REPO
  t.after(() => {
    if (previous === undefined) delete process.env.GH_REPO
    else process.env.GH_REPO = previous
  })
  process.env.GH_REPO = 'wrong/project'
  const calls = []
  const s = await repositoryStatus('other checkout', fixture(empty, calls))
  assert.equal(s.repo, repo)
  assert.deepEqual([s.runs, s.prs, s.issues, s.errors], [[], [], [], []])
  assert.equal(calls.length, 6)
  for (const { args, options } of calls) {
    assert.equal(options.cwd, resolve('other checkout'))
    assert.equal(options.env.GH_REPO, undefined)
    if (['run', 'pr'].includes(args[0])) assert.deepEqual(args.slice(-2), ['--repo', 'github.com/' + repo])
    if (args[0] === 'api') assert.ok(args.includes('repos/example/orchard/issues?state=open&per_page=100'))
  }
})

test('JSON agrees with the Claude pane for branch, CI, PRs and work signals', async () => {
  const data = {
    ...empty, status: '## topic...origin/topic [ahead 2, behind 1]\n M file\n',
    run: '[{"databaseId":1,"status":"completed","conclusion":"success"}]',
    pr: '[{"number":7,"title":"Fix #42"}]', branch: 'issue/9-test\n',
    api: '{"number":42,"title":"Fruit"}\n{"number":9}\n{"number":3}\n',
  }
  const pane = await fetchSnapshot(([cmd, ...args]) => fixture(data)(cmd, args), 1)
  const s = await repositoryStatus('.', fixture(data))
  for (const key of ['repo', 'branch', 'ahead', 'behind', 'dirty', 'runs', 'prs'])
    assert.deepEqual(s[key], pane[key])
  assert.deepEqual(s.issues, pane.open.map(i => ({ ...i, ...workState(i, pane) })))
  assert.deepEqual(s.issues.map(i => i.inWork), [true, true, false])
  data.api = '{"number":42,"status":{"name":"Backlog"}}\n{"number":3,"status":{"name":"In progress"}}'
  assert.deepEqual((await repositoryStatus('.', fixture(data))).issues.map(i => i.inWork), [false, true])
})

test('partial failures preserve healthy data without exposing diagnostics', async () => {
  const s = await repositoryStatus('.', fixture({
    ...empty, run: Error('secret'), pr: 'invalid secret', branch: Error('secret'), api: '{"number":5}',
  }))
  assert.deepEqual(s.errors, ['branches', 'prs', 'runs'])
  assert.equal(s.branch, 'main')
  assert.equal(s.issues[0].number, 5)
  assert.doesNotMatch(JSON.stringify(s), /secret/)
})

test('failed or credential-bearing repository lookup stops collection', async () => {
  for (const view of [Error('secret'), empty.repo.replace('github.com', 'secret@github.com')]) {
    const calls = []
    const s = await repositoryStatus('.', fixture({ ...empty, repo: view }, calls))
    assert.equal(calls.length, 1)
    assert.deepEqual(s.errors, ['repo'])
    assert.doesNotMatch(JSON.stringify(s), /secret/)
  }
})

test('live Node panes clean once while stale and read-only snapshots do nothing', async () => {
  const branch = 'issue/7-fix'
  let count = 0
  let stale = false
  async function run(argv) {
    let stdout = empty[argv[1]] ?? ''
    if (argv[1] === 'branch') stdout = branch
    if (argv.includes('--head')) stdout = JSON.stringify([{ headRefName:branch, number:8,
      headRefOid:'a'.repeat(40), url:'https://github.com/' + repo + '/pull/8', isCrossRepository:false, state:'MERGED' }])
    if (argv[0] === 'uv') { count++; stdout = '#7: skipped, unpushed commits' }
    return {stdout, stderr:'', exitCode:stale && argv[1] === 'status' ? 1 : 0}
  }
  const pane = {previous:[]}
  await fetchSnapshot(run, 1)
  stale = true
  await fetchSnapshot(run, 2, {pane})
  assert.equal(count, 0)
  stale = false
  pane.previous = (await fetchSnapshot(run, 3, {pane})).cleanup
  assert.deepEqual((await fetchSnapshot(run, 4, {pane})).cleanup, ['PR #8: #7: skipped, unpushed commits'])
  assert.equal(count, 1)
})
