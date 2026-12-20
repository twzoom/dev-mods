import { expect, test } from 'claude-code/testing'
import { dashboardChecksPending, dashboardPending, dashboardPrFields, dashboardCheckFields, graphPrs, restRuns, validateRestRuns } from './gh'

import { optionsFor, tierText, cleanupMerged, mergedPr, EMPTY, failedIssue, canRun, commandPlugin, isPluginOff, drawnRows, sortedRows, fetchSnapshot, fillTemplate, ownOptions, isIssueBranch, mergeArgv, mergeFirst, mergeStatus, openIssuesArgv, parseGitStatus, parseIssues, parseOpenIssues, parsePrs, parseRuns, runTiming, mergePr, mergeQuestion, dashboardDefaultBranch, rollup, searchArgv, workState } from './gh'

test('rollup: failure beats pending beats success', () => {
  expect(rollup([])).toBe('none')
  expect(rollup([{ conclusion: 'SUCCESS' }, { state: 'SUCCESS' }])).toBe('pass')
  expect(rollup([{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS' }])).toBe('pending')
  expect(rollup([{ status: 'IN_PROGRESS' }, { conclusion: 'FAILURE' }])).toBe('fail')
})

test('dashboard maps workflow runs and mixed PR checks using pane semantics', () => {
  const runs = [{ id: 12, name: 'CI', display_title: 'Build', status: 'in_progress', check_suite_node_id: 'CS_12',
    head_branch: 'main', created_at: '', updated_at: '', html_url: 'https://example.test/run/12' }]
  const prs = [{ id: 'PR_2', number: 2, labels: { nodes: [] }, closingIssuesReferences: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
      { name: 'build', status: 'IN_PROGRESS' }, { name: 'test', conclusion: 'FAILURE' },
    ] } } } }] } }]
  validateRestRuns({ workflow_runs: runs })
  expect(restRuns(runs)[0]!.state).toBe('pending')
  expect(graphPrs(prs)[0]!.checks).toBe('fail')
  expect(dashboardPending(runs, prs)).toEqual(['CS_12', 'PR_2'])
  expect(dashboardChecksPending({ nodes: [{ id: 'CS_12', __typename: 'CheckSuite', status: 'COMPLETED' },
    { ...prs[0], __typename: 'PullRequest' }] }, ['CS_12', 'PR_2'])).toBe(true)
  expect(dashboardPrFields('owner', 'repo', 'cursor').slice(-2)).toEqual(['-f', 'cursor=cursor'])
  expect(dashboardCheckFields(['CS_12']).slice(-2)).toEqual(['-f', 'ids[]=CS_12'])
})

test('git status line', () => {
  expect(parseGitStatus('## main...origin/main [ahead 2, behind 1]\n M a.py\n?? b\n')).toEqual({
    branch: 'main',
    ahead: 2,
    behind: 1,
    dirty: 2,
  })
})

test('work prompt template keeps unknown placeholders', () => {
  expect(fillTemplate('Do #{number} {nope}', { number: 7 })).toBe('Do #7 {nope}')
})

test('merge status and argv', () => {
  const [pr] = parsePrs(
    JSON.stringify([
      { number: 4, title: 't', isDraft: true, mergeable: 'CONFLICTING', statusCheckRollup: [{ conclusion: 'FAILURE' }] },
    ]),
  )
  expect(mergeStatus(pr!)).toEqual({ state: 'blocked', reasons: ['draft', 'conflicts', 'checks failing'] })
  expect(mergeArgv(4, 'squash', true)).toEqual(['gh', 'pr', 'merge', '4', '--squash', '--delete-branch'])
  expect(mergeArgv(4, 'squash', false, 'abc')).toEqual(['gh', 'pr', 'merge', '4', '--squash', '--match-head-commit', 'abc'])
})

test('fetchSnapshot reports gh failing in one line', async () => {
  const snap = await fetchSnapshot(async () => ({ exitCode: 1, stdout: '', stderr: 'not logged in\nmore' }), 5)
  expect(snap.error).toBe('not logged in')
  expect(snap.repo).toBe('')
})

test('issues carry their milestone', () => {
  const [a, b] = parseIssues(JSON.stringify([{ number: 1, title: 'a', milestone: { title: 'v1' } }, { number: 2, title: 'b', milestone: null }]))
  expect([a!.milestone, b!.milestone]).toEqual(['v1', ''])
})

test('issue search passes the trimmed query', () => {
  expect(searchArgv(' milestone:v1 bug ').slice(-2)).toEqual(['--search', 'milestone:v1 bug'])
})

test('ciRuns sets the run limit', async () => {
  const seen: string[][] = []
  await fetchSnapshot(
    async argv => {
      seen.push(argv)
      return { exitCode: 0, stdout: '{"nameWithOwner":"a/b"}', stderr: '' }
    },
    1,
    { ciRuns: 12 },
  )
  expect(seen.find(a => a[1] === 'run')?.[4]).toBe('12')
})

test('merge status: ready, waiting and blocked', () => {
  const status = (row: object) => mergeStatus(parsePrs(JSON.stringify([{ number: 1, mergeable: 'MERGEABLE', ...row }]))[0]!)
  expect(status({ mergeStateStatus: 'CLEAN' })).toEqual({ state: 'ready', reasons: [] })
  expect(status({ mergeStateStatus: 'UNKNOWN' }).state).toBe('waiting')
  expect(status({ mergeStateStatus: 'UNSTABLE', statusCheckRollup: [{ status: 'IN_PROGRESS' }] }).state).toBe('waiting')
  expect(status({ mergeStateStatus: 'DIRTY' })).toEqual({ state: 'blocked', reasons: ['conflicts'] })
  expect(status({ mergeStateStatus: 'BEHIND' })).toEqual({ state: 'blocked', reasons: ['behind base branch'] })
  expect(status({ mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }).reasons).toEqual(['review required'])
  expect(status({ mergeStateStatus: 'BLOCKED' }).reasons).toEqual(['branch protection'])
})

test('merge labels come first, the rest keep their order', () => {
  expect(mergeFirst(['bug', 'merge:auto', 'ui'])).toEqual(['merge:auto', 'bug', 'ui'])
  expect(mergeFirst([])).toEqual([])
})

test('issue branch names', () => {
  for (const name of ['42-fix', 'feature/42_fix', 'origin/issue-42', 'gh-42', 'fix-issue42']) expect(isIssueBranch(name, 42)).toBe(true)
  for (const name of ['main', '420-fix', 'issue-421', 'v1.42', 'release-42']) expect(isIssueBranch(name, 42)).toBe(false)
})

const lines = (...rows: object[]) => rows.map(r => JSON.stringify(r)).join('\n')
const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: '' })
const REPO = '{"nameWithOwner":"a/b","url":"https://git.example/a/b"}'

test('REST issues map to the web address, and tell whether the repo has statuses', () => {
  const row = { number: 1, url: 'api/1', html_url: 'u/1', created_at: 'then', assignees: [{ login: 'sam' }] }
  const without = parseOpenIssues(`${lines(row)}\nnot json\n`)
  expect(without.hasStatuses).toBe(false)
  expect(without.issues).toEqual([
    { number: 1, title: '', url: 'u/1', labels: [], assignees: ['sam'], milestone: '', createdAt: 'then', updatedAt: '', status: '' },
  ])
  expect(parseOpenIssues(lines({ ...row, status: null })).hasStatuses).toBe(true)
  expect(parseOpenIssues(lines({ ...row, status: { name: 'In review' } })).issues[0]!.status).toBe('In review')
})

test('all open issues are fetched with their status', async () => {
  const seen: string[][] = []
  const rows = Array.from({ length: 45 }, (_, i) => ({ number: i + 1, status: { name: 'Backlog' } }))
  const snap = await fetchSnapshot(async argv => {
    seen.push(argv)
    return ok(argv[1] === 'api' ? lines(...rows) : REPO)
  }, 1)
  expect(seen.find(a => a[1] === 'api')).toEqual(openIssuesArgv('git.example', 'a/b'))
  expect(openIssuesArgv('git.example', 'a/b')).toContain('--paginate')
  expect(snap.issues.length).toBe(45)
  expect(snap.hasStatuses).toBe(true)
})

const issue = (number: number, status: string, extra: object = {}) => ({
  ...parseIssues(JSON.stringify([{ number, url: `u/${number}`, ...extra }]))[0]!,
  status,
})
const signals = {
  prs: parsePrs(JSON.stringify([{ number: 9, closingIssuesReferences: [{ number: 1, url: 'u/1' }] }])),
  branches: ['main', '2-thing'],
}
const sam = { assignees: [{ login: 'sam' }] }

test('without statuses a PR, a branch or a Work press puts an issue in work, an assignee does not', () => {
  const snap = { ...signals, hasStatuses: false }
  expect(workState(issue(1, '', sam), snap)).toEqual({ inWork: true, notes: ['@sam', 'PR #9'] })
  expect(workState(issue(2, ''), snap)).toEqual({ inWork: true, notes: ['branch 2-thing'] })
  expect(workState(issue(3, '', sam), snap)).toEqual({ inWork: false, notes: [] })
  expect(workState(issue(3, ''), snap, [3])).toEqual({ inWork: true, notes: ['started here'] })
})

test('status decides when the repo has statuses', () => {
  const snap = { ...signals, hasStatuses: true }
  expect(workState(issue(1, 'Backlog', sam), snap, [1])).toEqual({ inWork: false, notes: ['PR #9', 'started here'] })
  expect(workState(issue(3, '', sam), snap)).toEqual({ inWork: false, notes: [] })
  expect(workState(issue(3, 'Ready'), snap).inWork).toBe(false)
  expect(workState(issue(3, 'In progress', sam), snap)).toEqual({ inWork: true, notes: ['In progress', '@sam'] })
  expect(workState(issue(2, 'In review'), snap)).toEqual({ inWork: true, notes: ['In review', 'branch 2-thing'] })
})

test('the drawn rows share one budget, In work first', () => {
  expect(drawnRows([1, 2], [3, 4, 5], 4)).toEqual({ work: [1, 2], issues: [3, 4], workLeft: 0, issuesLeft: 1 })
  expect(drawnRows([1, 2, 3], [4], 2)).toEqual({ work: [1, 2], issues: [], workLeft: 1, issuesLeft: 1 })
})

test('a cut issue list shows an error', async () => {
  const snap = await fetchSnapshot(async argv => ({ ...ok(argv[1] === 'repo' ? REPO : ''), isStdoutTruncated: argv[1] === 'api' }), 1)
  expect(snap.error).toContain('oldest are missing')
})

test('search results take their status from the open list', async () => {
  const snap = await fetchSnapshot(
    async argv => {
      if (argv[1] === 'api') return ok(lines({ number: 1, status: null }, { number: 2, status: { name: 'In progress' } }))
      return ok(argv[1] === 'issue' ? '[{"number":2}]' : REPO)
    },
    1,
    { query: 'bug' },
  )
  expect(snap.issues.map(i => [i.number, i.status])).toEqual([[2, 'In progress']])
  expect(snap.open.map(i => i.number)).toEqual([1, 2])
})

test('ownOptions: string options of any gh-status entry', () => {
  expect(ownOptions(undefined)).toEqual({})
  expect(ownOptions({ 'gh-status@x': null, 'other@x': { options: { workPrompt: 'no' } } })).toEqual({})
  expect(ownOptions({ 'gh-status@claude-mods': { options: { workPrompt: 'Do #{number}', planPrompt: '', ciRuns: 3 } } })).toEqual({
    workPrompt: 'Do #{number}',
    planPrompt: '',
  })
})

test('commandPlugin: the part before the colon', () => {
  expect(commandPlugin('py-flow:issue-work')).toBe('py-flow')
  expect(commandPlugin('review')).toBe('')
  expect(commandPlugin(':x')).toBe('')
})

test('canRun: listed or enabled plugin commands, any plain command', () => {
  const listed = [{ name: 'py-flow:issue-work' }]
  expect(canRun('review', [], {})).toBe(true)
  expect(canRun('py-flow:issue-work', listed, {})).toBe(true)
  expect(canRun('py-flow:issue-plan', [], { 'py-flow@claude-mods': true })).toBe(true)
  expect(canRun('py-flow:issue-plan', [], { 'py-flow@claude-mods': false, 'py-flowx@m': true })).toBe(false)
  expect(canRun('py-flow:issue-plan', [], undefined)).toBe(false)
})

test('isPluginOff: only an explicit false with no true turns a plugin off', () => {
  expect(isPluginOff('py-flow', undefined)).toBe(false)
  expect(isPluginOff('py-flow', 'off')).toBe(false)
  expect(isPluginOff('py-flow', {})).toBe(false)
  expect(isPluginOff('py-flow', { 'py-flow@claude-mods': false })).toBe(true)
  expect(isPluginOff('py-flow', { 'py-flow@a': false, 'py-flow@b': true })).toBe(false)
  expect(isPluginOff('py-flow', { 'py-flowx@m': false })).toBe(false)
})

test('failed auto PR resumes only an unambiguous open issue', () => {
  const open = parseIssues('[{"number":7,"url":"a"},{"number":8,"url":"b"}]')
  const [pr] = parsePrs(JSON.stringify([{ headRefName:'issue/7-fix', labels:[{name:'merge:auto'}],
    statusCheckRollup:[{ name:'lint', conclusion:'FAILURE' }, { context:'test', state:'ERROR' }] }]))
  expect(pr!.failures).toEqual(['lint','test'])
  expect(failedIssue(pr!, { ...EMPTY, open })?.number).toBe(7)
  expect(failedIssue({ ...pr!, closes:['b'] }, { ...EMPTY, open })).toBe(undefined)
  expect(failedIssue({ ...pr!, fork:true }, { ...EMPTY, open })).toBe(undefined)
  expect(failedIssue({ ...pr!, branch:'feature/7-fix' }, { ...EMPTY, open })).toBe(undefined)
  expect(failedIssue({ ...pr!, checks:'pass' }, { ...EMPTY, open })).toBe(undefined)
})

test('clean once and keep the skip visible', async () => {
  const branch = 'issue/4-fix'
  const snap = { ...EMPTY, repo:'a/b', branches:[branch] }
  const row = { headRefName:branch, number:8, headRefOid:'a'.repeat(40), url:'https://github.com/a/b/pull/8', isCrossRepository:false, state:'MERGED' }
  const calls: string[][] = []
  const run = async (argv: string[]) => {
    if (argv[0] === 'uv') calls.push(argv.slice(-5))
    return { exitCode:0, stderr:'', stdout:argv[0] === 'gh' ? JSON.stringify([row]) : '#4: skipped, dirty worktree' }
  }
  const lines = await cleanupMerged(run, snap)
  expect(await cleanupMerged(run, snap, lines)).toEqual(['PR #8: #4: skipped, dirty worktree'])
  row.state = 'CLOSED'
  expect(await cleanupMerged(run, snap)).toEqual([])
  row.state = 'MERGED'
  row.isCrossRepository = true
  expect(await cleanupMerged(run, snap)).toEqual([])
  expect(calls).toEqual([['cleanup','4','--merged',row.url,row.headRefOid]])
})

test('run timing uses start and completion, with queued and unknown states', () => {
  const startedAt = '2026-01-01T00:10:00Z'
  const now = Date.parse('2026-01-01T00:30:00Z')
  const runs = parseRuns(JSON.stringify([
    { status: 'completed', createdAt: '2026-01-01T00:00:00Z', startedAt, updatedAt: '2026-01-01T00:14:12Z' },
    { status: 'in_progress', startedAt },
    { status: 'queued', startedAt },
    { status: 'completed', startedAt },
  ]))
  expect(runs.map(run => runTiming(run, now))).toEqual([
    'started 20m ago · ran 4m 12s',
    'started 20m ago · running 20m 0s',
    'queued',
    'started 20m ago · duration unknown',
  ])
})

test('PR fetch keeps older candidates past the first thousand for both sort choices', async () => {
  const rows = Array.from({ length: 1001 }, (_, i) => ({
    number: 1001 - i, updatedAt: i === 1000 ? '2026-12-17T00:00:00Z' : '2026-12-16T00:00:00Z',
  }))
  const snap = await fetchSnapshot(async argv => {
    if (argv[1] === 'pr') return ok(JSON.stringify(rows.slice(0, Number(argv[4]))))
    return ok(REPO)
  }, 1)
  expect(snap.prs.length).toBe(1001)
  expect(sortedRows(snap.prs)[0]?.number).toBe(1)
  expect(sortedRows(snap.prs, true)[0]?.number).toBe(1)
})

test('truncated PR output fails the refresh before replacing a snapshot', async () => {
  const snap = await fetchSnapshot(async argv => argv[1] === 'pr'
    ? { ...ok('[{"number":'), isStdoutTruncated: true }
    : ok(REPO), 1)
  expect(snap.repo).toBe('')
  expect(snap.error).toContain('refresh output was truncated')
})

test('sort rows before drawing, with stable number ties and no mutation', () => {
  const rows = [
    { number: 8, updatedAt: '2026-12-17T00:00:00Z' },
    { number: 2, updatedAt: '2026-12-16T00:00:00Z' },
    { number: 4, updatedAt: '2026-12-17T00:00:00Z' },
    { number: 1 },
  ]
  expect(sortedRows(rows).map(r => r.number)).toEqual([1, 2, 4, 8])
  expect(sortedRows(rows, true).map(r => r.number)).toEqual([4, 8, 2, 1])
  expect(drawnRows([], sortedRows(rows, true), 1).issues[0]?.number).toBe(4)
  expect(rows.map(r => r.number)).toEqual([8, 2, 4, 1])
})

test('issue tier and planning indicators are independent of configured models', () => {
  const issue = parseIssues('[{"number":5,"labels":[{"name":"model:strongest"}]}]')[0]!
  expect(tierText(issue)).toBe('strongest · plan ?')
  issue.coding = {label:'model:strongest',tier:'balanced',planner:true}
  expect(tierText(issue)).toBe('balanced · planner')
  issue.coding.plan = 'approved'
  expect(tierText(issue)).toBe('balanced · plan approved')
  const preview = {host:'claude' as const,repo:'a/b',number:5,key:'a'.repeat(64),status:'changed',ready:false,
    choices:[{tier:'balanced',model:'user-alias',effort:'high'}]}
  expect(optionsFor(preview)).toEqual(['Reassess · user-alias / high'])
})

test('mergeQuestion and mergePr', async () => {
  const pr = (row: object) => parsePrs(JSON.stringify([{ number: 4, title: 'Fix', mergeable: 'MERGEABLE', ...row }]))[0]!
  expect(mergeQuestion(pr({ mergeStateStatus: 'CLEAN' }), 'squash', true))
    .toEqual({ question: 'Squash merge #4 "Fix" and delete its branch?', answer: 'Merge' })
  expect(mergeQuestion(pr({ mergeStateStatus: 'UNKNOWN' }), 'rebase', false))
    .toEqual({ question: 'Warning: mergeability not known yet. Really rebase merge #4 "Fix"?', answer: 'Merge anyway' })
  expect(mergeQuestion(pr({ isDraft: true }), 'squash', true)).toEqual({ blocked: '#4 is blocked: draft' })

  const runner = (state: string) => async (argv: string[]) => argv[2] === 'view'
    ? { exitCode: 0, stdout: state + '\n', stderr: '' }
    : { exitCode: 1, stdout: '', stderr: 'nope\nmore' }
  // A failed local tidy-up after a remote merge still counts as merged.
  expect(await mergePr(runner('MERGED'), 4, 'squash', true)).toEqual({ merged: true, message: 'Merged #4' })
  expect(await mergePr(runner('OPEN'), 4, 'squash', true)).toEqual({ merged: false, message: 'Merge of #4 failed: nope' })
  expect(pr({ baseRefName: 'trunk' }).base).toBe('trunk')
  const calls: string[][] = []
  await mergePr(async argv => { calls.push(argv); return { exitCode: 0, stdout: 'MERGED', stderr: '' } }, 4, 'squash', true, 'abc')
  expect(calls[0]).toEqual(mergeArgv(4, 'squash', true, 'abc'))
  expect(dashboardDefaultBranch({ repository: { defaultBranchRef: { name: 'trunk' } } })).toBe('trunk')
  expect(dashboardDefaultBranch({ repository: { defaultBranchRef: null } })).toBe('')
})

const mergedRow = { number: 8, url: 'https://github.com/o/r/pull/8', state: 'MERGED', isCrossRepository: false,
  headRefName: 'topic', headRefOid: 'a'.repeat(40) }
const answering = (rows: object[], exitCode = 0) => async () => ({ exitCode, stdout: JSON.stringify(rows), stderr: '' })

test('mergedPr finds one merged same-repo PR', async () => {
  expect(await mergedPr(answering([mergedRow]), 'O/R', 'topic')).toEqual({ number: 8, url: mergedRow.url, head: mergedRow.headRefOid })
  for (const rows of [[], [{ ...mergedRow, state: 'CLOSED' }], [{ ...mergedRow, isCrossRepository: true }],
    [mergedRow, { ...mergedRow, number: 9, state: 'OPEN' }], [mergedRow, { ...mergedRow, number: 9 }]]) {
    expect(await mergedPr(answering(rows), 'o/r', 'topic')).toBeUndefined()
  }
  await expect(mergedPr(answering([], 1), 'o/r', 'topic')).rejects.toThrow('GitHub could not be asked')
})

test('one failing gh lookup does not stop the next cleanup', async () => {
  const run = async (argv: string[]) => argv[0] === 'gh'
    ? argv[4] === 'issue/3-x' ? { exitCode: 1, stdout: '', stderr: 'no' }
      : { exitCode: 0, stdout: JSON.stringify([{ ...mergedRow, headRefName: 'issue/4-y' }]), stderr: '' }
    : { exitCode: 0, stdout: '#4: cleaned', stderr: '' }
  const snap = { ...EMPTY, repo: 'o/r', branches: ['issue/3-x', 'issue/4-y'] }
  expect(await cleanupMerged(run, snap)).toEqual(['PR #8: #4: cleaned'])
})
