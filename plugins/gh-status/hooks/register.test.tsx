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
