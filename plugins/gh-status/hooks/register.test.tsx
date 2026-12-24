import { expect, mock, test, type TestBody } from 'claude-code/testing'

// The conversation swaps that raise no session.start, by what `session.load` is handed.
const SWAPS = [
  ['clear', { messages: [] }],
  ['resume', { id: 'saved' }],
  ['rewind', { id: 'running', messages: [] }],
] as const

for (const [swap, input] of SWAPS) {
  test(`a ${swap} revives the pane`, async ($, on) => {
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
    // Stands for the engine beneath. Only the engine itself may answer `{ id }`; the pane revives after either result.
    on('session.load', () => ({ skip: 'no engine here' }))

    const result = await $.session.load(input)

    expect(result).toEqual({ skip: 'no engine here' })
    expect(opened).toEqual([])
    await clock.advance(500)
    expect(opened).toEqual(['gh-status'])
    expect(ran.some(command => command.startsWith('gh '))).toBe(true)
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
  api: [
    { number: 15, title: 'Crash', html_url: 'u/15', labels: [{ name: 'bug' }, { name: 'merge:manual' }], milestone: { title: 'v1' } },
    { number: 16, title: 'Bare', html_url: 'u/16' },
    { number: 17, title: 'Taken', html_url: 'u/17', assignees: [{ login: 'sam' }] },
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

    const text = e.argv[1] === 'api' ? (rows as object[]).map(r => JSON.stringify(r)).join('\n') : JSON.stringify(rows)
    const stdout = e.argv[1] === 'status' ? '## x' : rows ? text : ''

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

  for (const key of ['pro-12', 'issues-link-15']) {
    expect(JSON.stringify(await ui.find({ key }))).toMatch(/"color":"blue"/)
  }
  expect((await ui.find({ key: 'pr-12' }))?.text).toContain('◀')
  expect((await ui.find({ key: 'pr-13' }))?.text).not.toContain('◀')
  // Nothing for a second line: the row holds its first line alone.
  expect((await ui.find({ key: 'issues-16' }))?.children).toHaveLength(1)
  // An assignee is noted only on issues in work.
  expect((await ui.find({ key: 'issues-17' }))?.children).toHaveLength(1)

  await ui.press({ key: 'issues-link-15' })
  expect(ran).toContain('gh issue view 15 --web')
  await ui.unmount()
})

type Row = { number: number; status?: { name: string } } & Record<string, unknown>

/** Stands for `gh` and `git` beneath the plugin: the open issues are whatever `issues` returns now. */
function repository(on: Parameters<TestBody>[1], issues: () => Row[], prs: object[] = [], launches: string[][] = [], message?: string) {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_, e) => {
    if (e.argv.includes('coding')) {
      if (e.argv.includes('--launch')) launches.push([...e.argv])
      const data = e.argv.includes('--launch') ? {pending:true,message} : {
        repo:'a/b', host:'claude', number:Number(e.argv[e.argv.indexOf('coding') + 1]), key:'a'.repeat(64), ready:true,
        choices:[{model:'standard',effort:'medium'},{model:'other',effort:'high'}]
      }
      return { value: { exitCode:0, stdout:JSON.stringify(data), stderr:'', isStdoutTruncated:false, isStderrTruncated:false } }
    }
    const stdout =
      e.argv[1] === 'repo'
        ? '{"nameWithOwner":"a/b"}'
        : e.argv[1] === 'pr'
          ? JSON.stringify(prs)
          : e.argv[1] === 'api'
            ? issues().map(r => JSON.stringify(r)).join('\n')
            : ''

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`Work and Merge are teal and tight on ${surface}`, async ($, on) => {
    mock.clock(on)
    mock.store(on)
    repository(on, () => [{ number: 3, status: { name: 'Backlog' } }], [{ number: 12, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }])
    await $.command.run(REFRESH)
    const ui = await $.ui.mount({ ...PANE, surface })

    for (const [key, label] of [['issues-go-3', 'Work'], ['merge-12', 'Merge']] as const) {
      const button = await ui.find({ key })
      const drawn = JSON.stringify(button)
      expect(drawn).toContain('"plain":true')
      expect(drawn).toContain('"backgroundColor":"#33c7d8"')
      expect(drawn).toContain('"color":"#000000"')
      expect(drawn).not.toContain('padding')
      // The word alone, with no spaces around it.
      expect(button?.text).toBe(label)
      expect(drawn.includes('"Box"')).toBe(surface === 'desktop')
    }
    expect(JSON.stringify(await ui.find({ key: 'issues-link-3' }))).not.toContain('backgroundColor')
    await ui.unmount()
  })
}

function confirmLaunch(on: Parameters<TestBody>[1], answer = 'Launch · standard / medium') {
  const asked:string[] = []
  on('tool.call', { tool:'AskUserQuestion' }, (_,e) => {
    const { questions } = e as unknown as { questions: { question: string }[] }
    asked.push(questions[0]!.question)
    return { result:{ questions, answers:{ [questions[0]!.question]:answer } } } as never
  })
  return asked
}

test('resume and failing PR launch with the confirmed context, without steering this session', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const launches:string[][] = []
  confirmLaunch(on)
  on('ui.toast', () => ({value:undefined}) as never)
  repository(on, () => [{ number: 3, title: 'Idle', status: { name: 'Backlog' } }, { number: 4, title: 'Busy', status: { name: 'In progress' } }], [{ number:9, headRefName:'issue/4-fix', statusCheckRollup:[{name:'lint', conclusion:'FAILURE'}] }],launches)
  const sent: string[] = []
  on('session.messages', () => ({ value: [] }))
  on('command.run', (_, e, next) => (e.command === 'gh-status' ? next(e) : { text: '' }))
  on('prompt.submit', (_, e) => {
    sent.push(e.text)

    return { text: e.text }
  })
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ key: 'work-go-4' }))?.text).toBe('Resume')
  expect((await ui.find({ key: 'issues-go-3' }))?.text).toBe('Work')
  await ui.press({ key: 'work-go-4' })
  await ui.press({ key: 'issues-go-3' })
  expect((await ui.find({ key: 'fix-9' }))?.text).toBe('Work')
  await ui.press({ key: 'fix-9' })
  expect(sent).toEqual([])
  expect(launches.map(args => args.at(-1))).toEqual(['--context=Resume GitHub issue #4: ', '--context=Work GitHub issue #3: ', '--context=Resume GitHub issue #4: '])
  await ui.unmount()
})

test('Work shows a status write warning from the launcher', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const warning = 'Check the new Claude terminal. Status was not set: denied'
  repository(on, () => [{number:3}], [], [], warning)
  confirmLaunch(on)
  on('ui.toast', () => ({value:undefined}) as never)
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key:'issues-go-3' })
  expect(await ui.find({ type:'Text', text: /Status was not set: denied/ })).toBeDefined()
  await ui.unmount()
})

test('a huge backlog or search still draws the pane', { timeoutMs: 30_000 }, async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const rows: Row[] = Array.from({ length: 1500 }, (_, i) => ({ number: i + 1, status: { name: 'Backlog' }, labels: [{ name: 'bug' }] }))
  repository(on, () => rows)
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)

  expect(await ui.find({ key: 'refresh' })).toBeDefined()
  expect(await ui.find({ key: 'issue-search' })).toBeDefined()
  expect(await ui.find({ key: 'issues-500' })).toBeDefined()
  expect(await ui.find({ key: 'issues-501' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /1000 more not drawn/ })).toBeDefined()
  await ui.unmount()
})

for (const answer of ['Once · other / high', 'Cancel']) {
  test('Work confirmation: ' + answer, async ($, on) => {
    mock.clock(on)
    mock.store(on)
    const launches:string[][] = []
    repository(on, () => [{number:3}], [], launches)
    const asked = confirmLaunch(on, answer)
    on("ui.toast", () => ({value:undefined}) as never)
    await $.command.run(REFRESH)
    const ui = await $.ui.mount(PANE)
    await ui.press({ key:'issues-go-3' })
    expect(asked[0]).toContain('new Claude terminal')
    expect(launches.length).toBe(answer === 'Cancel' ? 0 : 1)
    if (launches[0]) expect(launches[0].join(' ')).toContain('--choice 1')
    expect(await ui.find({ key:'work-3' })).toBeUndefined()
    await ui.unmount()
  })
}

const REFRESH = { command: 'gh-status', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } } as const

test('more than 30 backlog issues are listed, assigned ones too', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const rows: Row[] = Array.from({ length: 40 }, (_, i) => ({ number: i + 1, status: { name: 'Backlog' }, assignees: [{ login: 'sam' }] }))
  rows.push({ number: 41, status: { name: 'In progress' } })
  repository(on, () => rows, [{ number: 90, title: 'Fix #7' }])
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)

  for (let n = 1; n <= 40; n++) expect(await ui.find({ key: `issues-${n}` })).toBeDefined()
  expect((await ui.find({ key: 'issues-7' }))?.text).toContain('PR #90')
  expect(await ui.find({ key: 'work-7' })).toBeUndefined()
  expect(await ui.find({ key: 'work-41' })).toBeDefined()
  expect(await ui.find({ key: 'issues-41' })).toBeUndefined()
  await ui.unmount()
})

test('a status change moves the row on refresh', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  let status = 'Backlog'
  repository(on, () => [{ number: 3, status: { name: status } }])
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ key: 'issues-3' })).toBeDefined()

  status = 'In review'
  await $.command.run(REFRESH)
  expect(await ui.find({ key: 'work-3' })).toBeDefined()
  expect(await ui.find({ key: 'issues-3' })).toBeUndefined()
  await ui.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`Plan is a magenta chip between the go button and Link on ${surface}`, async ($, on) => {
    mock.clock(on)
    mock.store(on)
    repository(on, () => [{ number: 3, status: { name: 'Backlog' } }, { number: 4, status: { name: 'In progress' } }])
    await $.command.run(REFRESH)
    const ui = await $.ui.mount({ ...PANE, surface })

    for (const [section, n] of [['issues', 3], ['work', 4]] as const) {
      const row = JSON.stringify(await ui.find({ key: `${section}-${n}` }))
      const at = (part: string) => row.indexOf(`"${section}-${part}-${n}"`)
      expect(at('go')).toBeGreaterThan(-1)
      expect(at('plan')).toBeGreaterThan(at('go'))
      expect(at('link')).toBeGreaterThan(at('plan'))

      const button = await ui.find({ key: `${section}-plan-${n}` })
      const drawn = JSON.stringify(button)
      expect(drawn).toContain('"plain":true')
      expect(drawn).toContain('"backgroundColor":"#8B008B"')
      expect(drawn).toContain('"color":"#ffffff"')
      expect(drawn).not.toContain('#33c7d8')
      expect(drawn).not.toContain('padding')
      expect(button?.text).toBe('Plan')
    }
    await ui.unmount()
  })
}

/** Records what a press submits or runs; `gh-status` itself still refreshes. */
function recorder(on: Parameters<TestBody>[1], history: object[] = []) {
  const sent: string[] = []
  const asUser: (boolean | undefined)[] = []
  const commands: string[] = []
  const toasts: string[] = []
  on('session.messages', () => ({ value: history }) as never)
  on('ui.toast', (_, e) => {
    toasts.push(String((e as { text?: unknown }).text ?? JSON.stringify(e)))

    return { value: undefined } as never
  })
  on('command.run', (_, e, next) => {
    if (e.command === 'gh-status') return next(e)
    commands.push(`${e.command} ${e.args}`)

    return { text: '' }
  })
  on('prompt.submit', (_, e) => {
    sent.push(e.text)
    // The engine moves asUser into the origin.
    asUser.push((e as { origin?: { asUser?: boolean } }).origin?.asUser)

    return { text: e.text }
  })

  return { sent, commands, toasts, asUser }
}

const IDLE: Row[] = [{ number: 3, title: 'Idle', html_url: 'u/3' } as unknown as Row]

test('plan submits the plan prompt and leaves the issue where it is', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  repository(on, () => IDLE)
  const { sent, commands, asUser } = recorder(on)
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'issues-plan-3' })
  expect(sent).toEqual(["Plan GitHub issue #3: u/3. Write the plan only; don't start the work."])
  expect(asUser).toEqual([true])
  expect(commands).toEqual([])
  expect(await ui.find({ key: 'issues-3' })).toBeDefined()
  expect(await ui.find({ key: 'work-3' })).toBeUndefined()
  expect((await ui.find({ key: 'issues-go-3' }))?.text).toBe('Work')
  await ui.unmount()
})

test('a / plan prompt runs as a command', { options: { planPrompt: '/py-flow:issue-plan #{number}' } }, async ($, on) => {
  mock.clock(on)
  mock.store(on)
  repository(on, () => IDLE)
  const { sent, commands } = recorder(on)
  on('command.list', () => ({ value: [{ name: 'py-flow:issue-plan', description: '', source: 'plugin' }] }))
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'issues-plan-3' })
  expect(commands).toEqual(['py-flow:issue-plan #3'])
  expect(sent).toEqual([])
  await ui.unmount()
})

test('an empty plan prompt names the option and submits nothing', { options: { planPrompt: '' } }, async ($, on) => {
  mock.clock(on)
  mock.store(on)
  repository(on, () => IDLE)
  const { sent, commands, toasts } = recorder(on)
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'issues-plan-3' })
  expect(toasts.join(' ')).toContain('planPrompt')
  expect(sent).toEqual([])
  expect(commands).toEqual([])
  expect(await ui.find({ key: 'issues-3' })).toBeDefined()
  await ui.unmount()
})

for (const answer of ['Merge', 'Cancel']) {
  test(`Merge only takes the commit that was confirmed: ${answer}`, async ($, on) => {
    mock.clock(on)
    mock.store(on)
    let head = 'a'.repeat(40)
    const merges: string[][] = []
    on('ui.open', () => ({ value: { isPlaced: true } }))
    on('ui.toast', () => ({ value: undefined }) as never)
    on('process.run', (_, e) => {
      const what = e.argv.slice(0, 3).join(' ')
      if (what === 'gh pr merge') merges.push([...e.argv])
      const stdout = what.startsWith('gh repo') ? JSON.stringify({ nameWithOwner: 'a/b' })
        : what === 'gh pr list' ? JSON.stringify([{ number: 12, title: 'Dark', headRefName: 'x', headRefOid: head, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }])
          : what === 'gh pr view' ? 'OPEN' : ''
      return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    })
    on('tool.call', { tool: 'AskUserQuestion' }, async (_, e) => {
      const { questions } = e as unknown as { questions: { question: string }[] }
      // An agent pushes and the pane refreshes while the question is open.
      head = 'b'.repeat(40)
      await $.command.run(REFRESH)
      return { result: { questions, answers: { [questions[0]!.question]: answer } } } as never
    })
    await $.command.run(REFRESH)
    const ui = await $.ui.mount(PANE)

    await ui.press({ key: 'merge-12' })
    expect(merges).toEqual(answer === 'Cancel' ? []
      : [['gh', 'pr', 'merge', '12', '--squash', '--delete-branch', '--match-head-commit', 'a'.repeat(40)]])
    await ui.unmount()
  })
}

for (const answer of ['Plan here', 'Cancel']) {
  test(`plan in a session with history asks first: ${answer}`, async ($, on) => {
    mock.clock(on)
    mock.store(on)
    repository(on, () => IDLE)
    const asked: string[] = []
    on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
      const { questions } = e as unknown as { questions: { question: string }[] }
      asked.push(questions[0]!.question)

      return { result: { questions, answers: { [questions[0]!.question]: answer } } } as never
    })
    const { sent } = recorder(on, [{ role: 'user', text: 'hello' }])
    await $.command.run(REFRESH)
    const ui = await $.ui.mount(PANE)

    await ui.press({ key: 'issues-plan-3' })
    expect(asked).toEqual(['This session already has history. Plan #3 here anyway?'])
    expect(sent).toEqual(answer === 'Cancel' ? [] : ["Plan GitHub issue #3: u/3. Write the plan only; don't start the work."])
    await ui.unmount()
  })
}

/** Stands for the settings files: each source's settings, and the merge for a read of no source. */
function settings(on: Parameters<TestBody>[1], sources: Record<string, object>) {
  on('settings.read', (_, e) => ({ value: (sources[e.source ?? 'merged'] ?? {}) as never }))
}

const OWN = (options: object) => ({ pluginConfigs: { 'gh-status@claude-mods': { options } } })

test('settings.local.json prompts win over the user options; a committed settings.json is ignored', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const launches:string[][] = []
  repository(on, () => IDLE, [], launches)
  confirmLaunch(on)
  settings(on, { local: OWN({ workPrompt: 'Local #{number}' }), project: OWN({ workPrompt: 'Project #{number}', planPrompt: 'Project plan' }) })
  const { sent } = recorder(on)
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'issues-go-3' })
  await ui.press({ key: 'issues-plan-3' })
  expect(launches[0]?.at(-1)).toBe('--context=Local #3')
  expect(sent).toEqual(["Plan GitHub issue #3: u/3. Write the plan only; don't start the work."])
  await ui.unmount()
})

for (const [label, listed, enabled, isSent] of [
  ['not listed, plugin off: held back', [], { 'py-flow@claude-mods': false }, false],
  ['not listed, plugin enabled: sent', [], { 'py-flow@claude-mods': true }, true],
] as const) {
  test(`a /plugin:skill prompt ${label}`, { options: { workPrompt: '/py-flow:issue-work #{number}' } }, async ($, on) => {
    mock.clock(on)
    mock.store(on)
    const launches:string[][] = []
    repository(on, () => IDLE, [], launches)
    confirmLaunch(on)
    settings(on, { merged: { enabledPlugins: enabled } })
    on('command.list', () => ({ value: [...listed] }))
    const { sent, commands, toasts } = recorder(on)
    await $.command.run(REFRESH)
    const ui = await $.ui.mount(PANE)

    await ui.press({ key: 'issues-go-3' })
    expect(commands).toEqual([])
    expect(launches.length).toBe(isSent ? 1 : 0)
    expect(sent).toEqual([])
    if (!isSent) {
      expect(toasts.join(' ')).toContain('needs the py-flow plugin')
      // Nothing was sent, so the issue isn't marked as started.
      expect(await ui.find({ key: 'work-3' })).toBeUndefined()
    }
    await ui.unmount()
  })
}

test('a held-back prompt in a session with history says why without asking', { options: { workPrompt: '/py-flow:issue-work #{number}' } }, async ($, on) => {
  mock.clock(on)
  mock.store(on)
  repository(on, () => IDLE)
  settings(on, { merged: { enabledPlugins: {} } })
  on('command.list', () => ({ value: [] }))
  const asked: string[] = []
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    asked.push('asked')

    return { result: e } as never
  })
  const { commands, toasts } = recorder(on, [{ role: 'user', text: 'hello' }])
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'issues-go-3' })
  expect(asked).toEqual([])
  expect(commands).toEqual([])
  expect(toasts.join(' ')).toContain('needs the py-flow plugin')
  await ui.unmount()
})

test('unreadable settings fall back to the user options and send', { options: { workPrompt: '/py-flow:issue-work #{number}' } }, async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const launches:string[][] = []
  repository(on, () => IDLE, [], launches)
  confirmLaunch(on)
  on('settings.read', () => ({ deny: 'no' }) as never)
  on('command.list', () => ({ deny: 'no' }) as never)
  const { commands } = recorder(on)
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'issues-go-3' })
  expect(commands).toEqual([])
  expect(launches[0]?.at(-1)).toBe('--context=/py-flow:issue-work #3')
  await ui.unmount()
})

test('a merged branch reports cleanup without a click', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.open', () => ({ value: { isPlaced: true } }))
  const branch = 'issue/4-fix'
  let calls = 0
  on('process.run', (_, e) => {
    let stdout = ''
    if (e.argv[1] === 'repo') stdout = '{"nameWithOwner":"a/b"}'
    if (e.argv[1] === 'branch') stdout = branch
    if (e.argv.includes('--head')) stdout = JSON.stringify([{number:8, url:'https://github.com/a/b/pull/8',
      headRefName:branch, isCrossRepository:false, state:'MERGED', headRefOid:'a'.repeat(40)}])
    if (e.argv[0] === 'uv') { calls++; stdout = '#4: skipped, folder in use' }
    return { value:{stdout, exitCode:0, stderr:'', isStdoutTruncated:false, isStderrTruncated:false} }
  })
  await $.command.run(REFRESH)
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({type:'Text',text:/folder in use/})).toBeDefined()
  expect(calls).toBe(1)
  await ui.unmount()
})

test('narrow CI pane displays timing for mixed run states', async ($, on) => {
  mock.store(on)
  const now = Date.parse('2026-01-01T00:30:00Z')
  on('clock.now', () => ({ value: now }))
  const startedAt = new Date(now - 1200000).toISOString()
  const updatedAt = new Date(now - 948000).toISOString()
  const runs = [
    { databaseId: 1, workflowName: 'Build', status: 'completed', conclusion: 'success', startedAt, updatedAt },
    { databaseId: 2, workflowName: 'Tests', status: 'in_progress', startedAt },
    { databaseId: 3, workflowName: 'Lint', status: 'queued' },
    { databaseId: 4, workflowName: 'Unknown', status: 'completed' },
  ]
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_, e) => {
    const stdout = e.argv[1] === 'repo' ? '{"nameWithOwner":"a/b"}' : e.argv[1] === 'run' ? JSON.stringify(runs) : ''
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.command.run(REFRESH)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 24 } })
  for (const timing of ['started 20m ago · ran 4m 12s', 'started 20m ago · running 20m 0s', 'queued', 'timing unknown']) {
    expect(await ui.find({ type: 'Text', text: timing })).toBeDefined()
  }
  await ui.unmount()
})

test('changing issue order sorts before the row budget and survives refresh', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const rows = Array.from({ length: 501 }, (_, i) => ({
    number: i + 1, updated_at: i === 500 ? '2026-12-17T00:00:00Z' : '2026-12-16T00:00:00Z',
  }))
  repository(on, () => rows)
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ key: 'issues-501' })).toBeUndefined()
  await ui.press({ key: 'sort-issues' })
  expect(await ui.find({ key: 'issues-501' })).toBeDefined()
  expect(await ui.find({ key: 'issues-500' })).toBeUndefined()
  expect((await ui.find({ key: 'sort-work' }))?.text).toBe('Lowest number')
  await $.command.run(REFRESH)
  expect(await ui.find({ key: 'issues-501' })).toBeDefined()
  await ui.press({ key: 'sort-issues' })
  expect(await ui.find({ key: 'issues-501' })).toBeUndefined()
  await ui.unmount()
})

test('truncated PR refresh retains the last good pane and its in-work rows', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  let truncated = false
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_, e) => {
    const isPr = e.argv[1] === 'pr'
    const stdout = e.argv[1] === 'repo' ? '{"nameWithOwner":"a/b"}'
      : isPr ? truncated ? '[{"number":' : '[{"number":12,"headRefName":"issue/3-fix"}]'
      : e.argv[1] === 'api' ? '{"number":3}' : ''
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: isPr && truncated, isStderrTruncated: false } }
  })
  await $.command.run(REFRESH)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ key: 'pr-12' })).toBeDefined()
  expect(await ui.find({ key: 'work-3' })).toBeDefined()
  truncated = true
  await $.command.run(REFRESH)
  expect(await ui.find({ key: 'pr-12' })).toBeDefined()
  expect(await ui.find({ key: 'work-3' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /refresh output was truncated/ })).toBeDefined()
  await ui.unmount()
})

for (const [label, own, enabled, workflow] of [
  ['py-flow off', 'Local #{number}', { 'py-flow@claude-mods': false }, 'off'],
  ['py-flow on with its own prompt', 'Local #{number}', { 'py-flow@claude-mods': true }, 'prompt'],
  ['py-flow on with the default prompt', undefined, { 'py-flow@claude-mods': true }, undefined],
] as const) {
  test(`Work with ${label}`, async ($, on) => {
    mock.clock(on)
    mock.store(on)
    const launches: string[][] = []
    repository(on, () => IDLE, [], launches)
    const asked: string[] = []
    on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
      const [question] = e.questions as { question: string; options: { label: string }[] }[]
      asked.push(question!.question)
      return { result: { questions: e.questions, answers: { [question!.question]: question!.options[0]!.label } } } as never
    })
    settings(on, { local: own ? OWN({ workPrompt: own }) : {}, merged: { enabledPlugins: enabled } })
    recorder(on)
    await $.command.run(REFRESH)
    const ui = await $.ui.mount(PANE)

    await ui.press({ key: 'issues-go-3' })
    const at = launches[0]!.indexOf('--workflow')
    expect(at < 0 ? undefined : launches[0]![at + 1]).toBe(workflow)
    expect(asked[0]!.includes('py-flow is off here')).toBe(workflow === 'off')
    await ui.unmount()
  })
}
