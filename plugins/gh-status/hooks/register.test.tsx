import { expect, mock, test } from 'claude-code/testing'

// Each source with whether it swaps the conversation of a running session.
const SOURCES = [
  ['clear', true],
  ['resume', true],
  ['fork', true],
  ['startup', false],
  ['compact', false],
] as const

for (const [source, isSwap] of SOURCES) {
  test(`SessionStart ${source} ${isSwap ? 'revives' : 'leaves'} the pane`, async ($, on) => {
    const clock = mock.clock(on)
    mock.store(on)
    const opened: string[] = []
    const ran: string[] = []
    on('ui.panes', () => ({ value: [] }))
    on('ui.open', (_, e) => {
      opened.push(e.id)

      return { value: { isPlaced: true } }
    })
    // No gh here: a failed fetch is enough to show a refresh was tried.
    on('process.run', (_, e) => {
      ran.push(e.argv.join(' '))

      return { value: { exitCode: 1, stdout: '', stderr: 'no gh', isStdoutTruncated: false, isStderrTruncated: false } }
    })
    // Stands for the settings hooks beneath the plugin.
    on('classic.SessionStart', () => ({ additionalContext: ['from settings'] }))

    const result = await $.classic.SessionStart({ source })

    expect(result.additionalContext).toEqual(['from settings'])
    expect(opened).toEqual([])
    await clock.advance(500)
    expect(opened).toEqual(isSwap ? ['gh-status'] : [])
    expect(ran.some(command => command.startsWith('gh '))).toBe(isSwap)
  })
}

const PANE = {
  plugin: 'gh-status',
  component: 'Pane',
  requestId: 'gh-status',
  surface: 'terminal',
  props: { title: 'GitHub', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

const GH: Record<string, unknown> = {
  repo: { nameWithOwner: 'a/b' },
  pr: [
    { number: 12, title: 'Add dark mode', headRefName: 'x', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', labels: [{ name: 'merge:auto' }] },
    { number: 13, title: 'Fix login crash', mergeable: 'CONFLICTING', labels: [{ name: 'bug' }, { name: 'merge:manual' }] },
  ],
  issue: [
    { number: 15, title: 'Crash', url: 'u/15', labels: [{ name: 'bug' }, { name: 'merge:manual' }], milestone: { title: 'v1' } },
    { number: 16, title: 'Bare', url: 'u/16' },
    { number: 17, title: 'Taken', url: 'u/17', assignees: [{ login: 'sam' }] },
  ],
}

test('pane rows: buttons and links, blocked PRs without Merge, merge label first', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const ran: string[] = []
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_, e) => {
    ran.push(e.argv.join(' '))
    const rows = e.argv[0] === 'gh' ? GH[e.argv[1]!] : undefined

    const stdout = e.argv[1] === 'status' ? '## x' : rows ? JSON.stringify(rows) : ''

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.command.run({ command: 'gh-status', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } })
  const ui = await $.ui.mount(PANE)

  for (const key of ['merge-12', 'pro-12', 'pro-13', 'issues-go-15', 'issues-link-15']) {
    expect(await ui.find({ key })).toBeDefined()
  }
  expect(await ui.find({ key: 'merge-13' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /conflicts · merge:manual · bug/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /merge:manual · bug · ⚑ v1/ })).toBeDefined()

  for (const key of ['merge-12', 'issues-go-15']) {
    expect(JSON.stringify(await ui.find({ key }))).toMatch(/"bold":true,"backgroundColor":"claude","color":"inverseText"/)
  }
  for (const key of ['pro-12', 'issues-link-15']) {
    expect(JSON.stringify(await ui.find({ key }))).toMatch(/"color":"blue"/)
  }
  expect((await ui.find({ key: 'pr-12' }))?.text).toContain('◀')
  expect((await ui.find({ key: 'pr-13' }))?.text).not.toContain('◀')
  // Nothing for a second line: the row holds its first line alone.
  expect((await ui.find({ key: 'issues-16' }))?.children).toHaveLength(1)
  expect((await ui.find({ key: 'work-17' }))?.text).toContain('@sam')

  await ui.press({ key: 'issues-link-15' })
  expect(ran).toContain('gh issue view 15 --web')
  await ui.unmount()
})
