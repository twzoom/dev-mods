import { expect, test } from 'claude-code/testing'

import { fetchSnapshot, issueArgv, fillTemplate, isIssueBranch, mergeArgv, mergeFirst, mergeStatus, parseGitStatus, parseIssues, parsePrs, rollup, workSignals } from './gh'

test('rollup: failure beats pending beats success', () => {
  expect(rollup([])).toBe('none')
  expect(rollup([{ conclusion: 'SUCCESS' }, { state: 'SUCCESS' }])).toBe('pass')
  expect(rollup([{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS' }])).toBe('pending')
  expect(rollup([{ status: 'IN_PROGRESS' }, { conclusion: 'FAILURE' }])).toBe('fail')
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
  expect(mergeStatus(pr)).toEqual({ state: 'blocked', reasons: ['draft', 'conflicts', 'checks failing'] })
  expect(mergeArgv(4, 'squash', true)).toEqual(['gh', 'pr', 'merge', '4', '--squash', '--delete-branch'])
})

test('fetchSnapshot reports gh failing in one line', async () => {
  const snap = await fetchSnapshot(async () => ({ exitCode: 1, stdout: '', stderr: 'not logged in\nmore' }), 5)
  expect(snap.error).toBe('not logged in')
  expect(snap.repo).toBe('')
})

test('issues carry their milestone', () => {
  const [a, b] = parseIssues(JSON.stringify([{ number: 1, title: 'a', milestone: { title: 'v1' } }, { number: 2, title: 'b', milestone: null }]))
  expect([a.milestone, b.milestone]).toEqual(['v1', ''])
})

test('issue search adds --search only for a non-empty query', () => {
  expect(issueArgv('  ')).not.toContain('--search')
  expect(issueArgv(' milestone:v1 bug ').slice(-2)).toEqual(['--search', 'milestone:v1 bug'])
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

test('work signals come from PRs, branches, assignees and the Work button', () => {
  const [linked, branched, idle] = parseIssues(
    JSON.stringify([
      { number: 1, url: 'u/1', assignees: [{ login: 'sam' }] },
      { number: 2, url: 'u/2' },
      { number: 3, url: 'u/3' },
    ]),
  )
  const snap = { prs: parsePrs(JSON.stringify([{ number: 9, closingIssuesReferences: [{ number: 1, url: 'u/1' }] }])), branches: ['main', '2-thing'] }
  expect(workSignals(linked!, snap)).toEqual(['@sam', 'PR #9'])
  expect(workSignals(branched!, snap)).toEqual(['branch 2-thing'])
  expect(workSignals(idle!, snap)).toEqual([])
  expect(workSignals(idle!, snap, [3])).toEqual(['started here'])
})

test('a search keeps the full open list for finding issues in work', async () => {
  const snap = await fetchSnapshot(
    async argv => {
      if (argv[1] !== 'issue') return { exitCode: 0, stdout: '{"nameWithOwner":"a/b"}', stderr: '' }
      const rows = argv.includes('--search') ? [{ number: 2 }] : [{ number: 1 }, { number: 2 }]
      return { exitCode: 0, stdout: JSON.stringify(rows), stderr: '' }
    },
    1,
    { query: 'bug' },
  )
  expect(snap.issues.map(i => i.number)).toEqual([2])
  expect(snap.open.map(i => i.number)).toEqual([1, 2])
})
