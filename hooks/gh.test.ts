import { expect, test } from 'claude-code/testing'

import { fetchSnapshot, fillTemplate, mergeArgv, mergeWarnings, parseGitStatus, parseIssues, parsePrs, rollup } from './gh'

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

test('merge warnings and argv', () => {
  const [pr] = parsePrs(
    JSON.stringify([
      { number: 4, title: 't', isDraft: true, mergeable: 'CONFLICTING', statusCheckRollup: [{ conclusion: 'FAILURE' }] },
    ]),
  )
  expect(mergeWarnings(pr)).toEqual(['it is a draft', 'checks are failing', 'it has merge conflicts'])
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
