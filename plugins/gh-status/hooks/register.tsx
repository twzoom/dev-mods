import { atom, read, update } from 'claude-code'
import type { EngineInterface as Api, Register } from 'claude-code'

import type { Snapshot } from '../types'
import { coding, isPluginOff, optionsFor, tierText, DEFAULTS, EMPTY, ago, runTiming, canRun, commandPlugin, drawnRows, sortedRows, PR_ROWS_DRAWN, failedIssue, fetchSnapshot, fillTemplate, mergeArgv, mergeFirst, mergeStatus, ownOptions, workState } from './gh'
import type { WorkState } from './gh'

const PANE = 'gh-status'
const FAST_MS = 15_000
const CHIP = '#33c7d8'

const snapshot = atom({ plugin: 'gh-status', key: 'snapshot' } as const, EMPTY, { shape: 'snapshot-3' })
const collapsed = atom({ plugin: 'gh-status', key: 'collapsed' } as const, [] as string[], { shape: 'collapsed-1' })
const recent = atom({ plugin: 'gh-status', key: 'recent' } as const, [] as string[], { shape: 'recent-1' })
const note = atom({ plugin: 'gh-status', key: 'note' } as const, '', { shape: 'note-1' })
const query = atom({ plugin: 'gh-status', key: 'query' } as const, '', { shape: 'query-1' })

const MARK = { pass: '✓', fail: '✗', pending: '●', none: '·' } as const
const COLOR = { pass: 'green', fail: 'red', pending: 'yellow', none: undefined } as const
const MERGE = {
  ready: { color: 'green', text: '✓ ready to merge' },
  waiting: { color: 'yellow', text: '● waiting' },
  blocked: { color: 'red', text: '✗ blocked' },
} as const

// Set by `register` from the plugin's options; read by the helpers below.
const cfg = { ...DEFAULTS, refreshMs: DEFAULTS.refreshSeconds * 1000 }

// What each issue button says and submits.
type Mode = 'work' | 'resume' | 'plan'
const MODES = {
  work: { ask: 'Start work on', answer: 'Start here', action: 'Work', option: 'workPrompt' },
  resume: { ask: 'Resume work on', answer: 'Resume here', action: 'Resume', option: 'resumePrompt' },
  plan: { ask: 'Plan', answer: 'Plan here', action: 'Plan', option: 'planPrompt' },
} as const
const PLAN_CHIP = '#8B008B'

const run = ($: Api) => async (argv: string[]) => {
  try {
    return await $.process.run(argv, { timeoutMs: 30_000 })
  } catch (error) {
    return { exitCode: 1, stdout: '', stderr: String(error) }
  }
}

async function refresh($: Api) {
  const prev = await read($, snapshot)
  const next = await fetchSnapshot(run($), await $.clock.now(), {
    ciRuns: cfg.ciRuns, query: await read($, query), pane: { previous: prev.cleanup ?? [], repo: prev.repo },
  })
  // Keep the last good data when a refresh fails outright.
  await update($, snapshot, () => (next.repo || !prev.repo ? next : { ...prev, error: next.error }))
}

// Bring the pane back to a drawn, filled state. Safe to call at any time: /clear swaps the
// conversation without a session.start, and the pane can be left undrawn or empty.
let reviving = false
async function revive($: Api) {
  if (reviving) return
  reviving = true
  try {
    const saved = await $.store.get('collapsed')
    if (Array.isArray(saved)) await update($, collapsed, () => saved.map(String))
    const panes = await $.ui.panes()
    if (!panes.some(p => p.id === PANE)) await $.ui.open({ id: PANE, title: 'GitHub' })
    await refresh($)
    $.ui.invalidate('ui.render')
  } catch (error) {
    await update($, note, () => `Pane refresh failed: ${String(error)}`)
  } finally {
    reviving = false
  }
}

async function flash($: Api, text: string) {
  await update($, note, () => text)
  $.ui.toast(text)
}

async function toggle($: Api, section: string) {
  const list = await update($, collapsed, l => (l.includes(section) ? l.filter(s => s !== section) : [...l, section]))
  await $.store.set('collapsed', list)
}

async function openWeb($: Api, kind: 'issue' | 'pr' | 'run', id: number) {
  await run($)(['gh', kind, 'view', String(id), '--web'])
}

// The project's own options, from `.claude/settings.local.json` only: a committed settings file would let whoever wrote
// the repo choose what a press sends as the person's words. Claude Code hands `register` the user-level ones alone.
async function localOptions($: Api): Promise<Record<string, string>> {
  try {
    return ownOptions(await $.settings.read({ key: 'pluginConfigs', source: 'local' }))
  } catch {
    return {}
  }
}

// Whether a `/plugin:skill` command can run here. Unreadable state doesn't hold the press back.
async function isRunnable($: Api, command: string) {
  try {
    return canRun(command, await $.command.list(), await $.settings.read({ key: 'enabledPlugins' }))
  } catch {
    return true
  }
}

// Whether this repo turns py-flow off, so no hook will record the session. Unreadable settings count as on.
async function isFlowOff($: Api) {
  try {
    return isPluginOff('py-flow', await $.settings.read({ key: 'enabledPlugins' }))
  } catch {
    return false
  }
}

async function startWork($: Api, snap: Snapshot, issue: Snapshot['issues'][number], mode: Mode) {
  const { ask, answer: go, action, option } = MODES[mode]
  // What can't be sent is said before any question.
  const own = await localOptions($)
  const text = fillTemplate(own[option] ?? cfg[option], { number: issue.number, title: issue.title, url: issue.url, repo: snap.repo })
  if (!text.trim()) return flash($, `${action} prompt is empty: set ${option} in the plugin options or .claude/settings.local.json`)
  // A prompt starting with "/" can't go through prompt.submit: it runs as the command.
  const slash = /^\/([^\s/]+)\s*([\s\S]*)$/.exec(text.trim())
  if (slash && !(await isRunnable($, slash[1]!))) {
    return flash($, `${action} not sent: /${slash[1]!} needs the ${commandPlugin(slash[1]!)} plugin, not enabled in this session`)
  }
  if (mode !== 'plan') {
    if (snap.error) return flash($, 'Refresh before launching.')
    try {
      const preview = await coding(run($), snap.repo, issue.number, 'claude')
      // Without py-flow there is no skill or check to wrap the prompt in; with it, the repo's own prompt names the workflow.
      const workflow = (await isFlowOff($)) ? 'off' as const : own[option] !== undefined ? 'prompt' as const : undefined
      const isOff = workflow === 'off'
      // Nothing to reassess without py-flow: the choice starts work.
      const choices = optionsFor(isOff && preview.status === 'changed' ? { ...preview, status: 'ready' } : preview)
      const answer = await $.ui.ask(
        action + ' #' + issue.number + ' in a new Claude terminal? ' +
        (isOff ? 'py-flow is off here: the model check is skipped.' : preview.status === 'changed' ? 'Reassess requirements, then preview again.' : preview.ready ? 'Once overrides only this launch.' : 'Tier ' + preview.status + '. Choose once or fix the label on GitHub.'),
        [...choices, 'Cancel'],
      )
      const choice = choices.indexOf(String(answer))
      if (choice < 0) return
      await coding(run($), snap.repo, issue.number, 'claude', { action: mode, key: preview.key, choice, context: text, workflow })
      return flash($, isOff ? 'Check the new Claude terminal for #' + issue.number
        : preview.status === 'changed' ? 'Check the assessment, then preview again.' : 'Check the new Claude terminal for verification of #' + issue.number)
    } catch (error) { return flash($, String(error)) }
  }
  const history = await $.session.messages()
  // /clear leaves its own caveat and command rows behind: they aren't real history.
  const real = Array.isArray(history) ? history.filter(m => !/^\s*<(local-command-|command-name>)/.test(m.text ?? '')) : []
  if (real.length > 0) {
    const answer = await $.ui.ask(
      `This session already has history. ${ask} #${issue.number} here anyway?`,
      [go, 'Cancel'],
    )
    if (answer !== go) return
  }
  try {
    if (slash) {
      try {
        await $.command.run({ command: slash[1]!, args: slash[2] })
        return
      } catch {
        // Unknown command: fall back to asking the model to use it as a skill.
        await $.prompt.submit({ text: `Use the ${slash[1]!} skill: ${slash[2]}`.trim(), asUser: true })
        return
      }
    }
    // asUser: read as the person's own words.
    const result = await $.prompt.submit({ text, asUser: true })
    if (result && 'drop' in result && result.drop) {
      await flash($, `${action} prompt was dropped: ${result.drop}`)
    }
  } catch (error) {
    await flash($, `${action} failed: ${String(error)}`)
  }
}

async function merge($: Api, pr: Snapshot['prs'][number]) {
  const { state: readiness, reasons: warnings } = mergeStatus(pr)
  if (readiness === 'blocked') return flash($, `#${pr.number} is blocked: ${warnings.join(', ')}`)
  const what = `${cfg.mergeMethod} merge #${pr.number} "${pr.title}"${cfg.deleteBranch ? ' and delete its branch' : ''}`
  const question = warnings.length
    ? `Warning: ${warnings.join(', ')}. Really ${what}?`
    : `${what[0]!.toUpperCase()}${what.slice(1)}?`
  const answer = await $.ui.ask(question, [warnings.length ? 'Merge anyway' : 'Merge', 'Cancel'])
  if (!answer.startsWith('Merge')) return

  await flash($, `Merging #${pr.number}…`)
  const result = await run($)(mergeArgv(pr.number, cfg.mergeMethod, cfg.deleteBranch))
  // gh can merge remotely and still fail to tidy a local branch: ask GitHub.
  const state = await run($)(['gh', 'pr', 'view', String(pr.number), '--json', 'state', '-q', '.state'])
  if (state.stdout.trim() === 'MERGED') await flash($, `Merged #${pr.number}`)
  else await flash($, `Merge of #${pr.number} failed: ${(result.stderr || result.stdout).trim().split('\n')[0]}`)
  await refresh($)
}

export const register: Register = (on, options) => {
  cfg.ciRuns = Math.min(30, Math.max(1, Number(options.ciRuns ?? DEFAULTS.ciRuns)))
  cfg.refreshMs = Math.max(15, Number(options.refreshSeconds ?? DEFAULTS.refreshSeconds)) * 1000
  cfg.workPrompt = String(options.workPrompt ?? DEFAULTS.workPrompt)
  cfg.resumePrompt = String(options.resumePrompt ?? DEFAULTS.resumePrompt)
  cfg.planPrompt = String(options.planPrompt ?? DEFAULTS.planPrompt)
  cfg.mergeMethod = String(options.mergeMethod ?? DEFAULTS.mergeMethod)
  cfg.deleteBranch = (options.deleteBranch ?? DEFAULTS.deleteBranch) !== false

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'gh-status', description: 'Show GitHub status (CI, PRs, issues) in a pane' })
    const saved = await $.store.get('collapsed')
    if (Array.isArray(saved)) await update($, collapsed, () => saved.map(String))
    void $.ui.open({ id: PANE, title: 'GitHub' })
    void refresh($)

    $.clock.every(FAST_MS, async () => {
      const snap = await read($, snapshot)
      const panes = await $.ui.panes()
      if (!snap.repo || !panes.some(p => p.id === PANE)) return revive($)
      // GitHub works out mergeability lazily, so poll quickly until it answers.
      const isRunning = snap.runs.some(r => r.state === 'pending') || snap.prs.some(p => p.mergeState === 'UNKNOWN')
      if (isRunning || (await $.clock.now()) - snap.fetchedAt >= cfg.refreshMs) await refresh($)
    })

    return next(e)
  })

  // /clear (and /resume, /branch) swap the conversation without a new session.start:
  // bring the pane back and refill it.
  on('session.load', async ($, e, next) => {
    const result = await next(e)
    // Let the new conversation bind before redrawing.
    void $.clock.after(500, () => revive($))

    return result
  })

  on('command.run', { command: 'gh-status' }, async $ => {
    await $.ui.open({ id: PANE, title: 'GitHub' })
    await refresh($)

    return { text: 'GitHub pane refreshed.' }
  })

  // Refresh right after anything that changes GitHub's state.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (/\b(git\s+(push|merge|pull)|gh\s|pr[-_]flow)/.test(String((e as { command?: string }).command ?? ''))) void refresh($)

    return ran
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const search = await read($, query)
    const snap = await read($, snapshot)
    const closed = await read($, collapsed)
    const newest = await read($, recent)
    const message = await read($, note)
    const now = await $.clock.now()

    if (snap.error && !snap.repo) {
      return (
        <Box flexDirection="column">
          <Text color="red">{snap.error}</Text>
          <Text dimColor>Needs the gh CLI, logged in, in a GitHub repo.</Text>
          <Button key="retry" onPress={() => refresh($)}>Retry</Button>
        </Box>
      )
    }

    const head = (id: string, label: string, count: number) => (
      <Box gap={1}>
      <Button key={`sec-${id}`} plain label={`${closed.includes(id) ? '▸' : '▾'} ${label} (${count})`} onPress={() => toggle($, id)} />
        {id !== 'ci' && !closed.includes(id) && <Button key={`sort-${id}`} plain label={newest.includes(id) ? 'Most recent' : 'Lowest number'} onPress={() => update($, recent, current => current.includes(id) ? current.filter(s => s !== id) : [...current, id])} />}
      </Box>
    )

    const inWork = sortedRows(snap.open.filter(i => workState(i, snap).inWork), newest.includes('work'))
    // Issues in work have their own section; search results show every match.
    const listed = sortedRows(search ? snap.issues : snap.issues.filter(i => !workState(i, snap).inWork), newest.includes('issues'))

    // A collapsed section takes no rows from the budget.
    const drawn = drawnRows(closed.includes('work') ? [] : inWork, closed.includes('issues') ? [] : listed)
    const more = (left: number) => left > 0 && <Text dimColor>  {left} more not drawn: use search</Text>

    // A filled chip hugging its word: the terminal's own button is only a pair of brackets. The desktop app draws a
    // native button, with its own color and padding, unless the plain Button is a card (holds a Box).
    const chip = (key: string, label: string, onPress: () => Promise<unknown>, background = CHIP, color = '#000000') => (
      <Button key={key} plain label={label} onPress={onPress}>
        {e.surface === 'desktop' ? (
          <Box backgroundColor={background}>
            <Text bold color={color}>{label}</Text>
          </Box>
        ) : (
          <Text bold backgroundColor={background} color={color}>{label}</Text>
        )}
      </Button>
    )
    const link = (key: string, kind: 'issue' | 'pr', id: number) => (
      <Button key={key} plain label="Link" onPress={() => openWeb($, kind, id)}>
        <Text color="blue">Link</Text>
      </Button>
    )

    // `section` keeps button keys unique when a search result is also listed under In work.
    const issueRow = (section: string, i: Snapshot['issues'][number], { inWork: isResume, notes }: WorkState) => {
      const tags = [...mergeFirst(i.labels), i.milestone && `⚑ ${i.milestone}`].filter(Boolean).join(' · ')

      return (
        <Box key={`${section}-${i.number}`} flexDirection="column">
          <Box gap={1}>
            <Box flexShrink={0} gap={1}>
              {chip(`${section}-go-${i.number}`, isResume ? 'Resume' : 'Work', () => startWork($, snap, i, isResume ? 'resume' : 'work'))}
              {chip(`${section}-plan-${i.number}`, 'Plan', () => startWork($, snap, i, 'plan'), PLAN_CHIP, '#ffffff')}
              {link(`${section}-link-${i.number}`, 'issue', i.number)}
            </Box>
            <Text wrap="truncate-end">{tierText(i)} · #{i.number} {i.title}</Text>
          </Box>
          {(tags !== '' || notes.length > 0) && (
            <Text wrap="truncate-end">
              {'  '}
              <Text dimColor>{tags}{tags && notes.length ? ' · ' : ''}</Text>
              <Text color="cyan">{notes.join(' · ')}</Text>
            </Text>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Text bold wrap="truncate-end">{snap.repo || 'Loading…'}</Text>
        <Text dimColor wrap="truncate-end">
          {snap.branch}
          {snap.ahead ? ` ↑${snap.ahead}` : ''}
          {snap.behind ? ` ↓${snap.behind}` : ''}
          {snap.dirty ? ` ~${snap.dirty}` : ''}
          {snap.fetchedAt ? ` · ${ago(new Date(snap.fetchedAt).toISOString(), now) || '0s'} ago` : ''}
        </Text>
        {snap.cleanup?.map(line => <Text key={line}>{line}</Text>)}
        {snap.error && <Text color="yellow" wrap="truncate-end">{snap.error}</Text>}
        {message && <Text dimColor wrap="truncate-end">{message}</Text>}
        <Button key="refresh" plain label="↻ Refresh" onPress={() => refresh($)} />

        {head('ci', 'CI', snap.runs.length)}
        {!closed.includes('ci') &&
          snap.runs.map(r => (
            <Box key={`run-${r.id}`} flexDirection="column">
              <Box>
                <Button key={`run-${r.id}`} plain label={MARK[r.state]} onPress={() => openWeb($, 'run', r.id)} />
                <Text color={COLOR[r.state]} wrap="truncate-end">
                  {' '}{r.workflow} <Text dimColor>{r.branch}</Text>
                </Text>
              </Box>
              <Text dimColor>{runTiming(r, now)}</Text>
            </Box>
          ))}

        {head('prs', 'Pull requests', snap.prs.length)}
        {!closed.includes('prs') && snap.prs.length === 0 && <Text dimColor>  none open</Text>}
        {!closed.includes('prs') &&
          sortedRows(snap.prs, newest.includes('prs')).slice(0, PR_ROWS_DRAWN).map(pr => {
            const failed = failedIssue(pr, snap)
            const merging = mergeStatus(pr)
            const labels = mergeFirst(pr.labels)

            return (
              <Box key={`pr-${pr.number}`} flexDirection="column">
                <Box gap={1}>
                  <Box flexShrink={0} gap={1}>
                    {merging.state !== 'blocked' && chip(`merge-${pr.number}`, 'Merge', () => merge($, pr))}
                    {link(`pro-${pr.number}`, 'pr', pr.number)}
                    <Text color={COLOR[pr.checks]}>{MARK[pr.checks]}</Text>
                  </Box>
                  <Text wrap="truncate-end">
                    #{pr.number} {pr.isDraft ? '[draft] ' : ''}
                    {pr.title}
                  </Text>
                  {pr.branch === snap.branch && (
                    <Box flexShrink={0}>
                      <Text>◀</Text>
                    </Box>
                  )}
                </Box>
                {!!pr.failures?.length && <Box gap={1}>
                  {failed && chip(`fix-${pr.number}`, 'Work', () => startWork($, snap, failed, 'resume'))}
                  <Text color="red">{pr.failures.join(', ')}</Text>
                </Box>}
                <Text wrap="truncate-end">
                  {'  '}
                  <Text color={MERGE[merging.state].color}>
                    {MERGE[merging.state].text}
                    {merging.reasons.length ? `: ${merging.reasons.join(', ')}` : ''}
                  </Text>
                  <Text dimColor>{labels.map(l => ` · ${l}`).join('')}</Text>
                </Text>
              </Box>
            )
          })}

        {!closed.includes('prs') && snap.prs.length > PR_ROWS_DRAWN && <Text dimColor>  {snap.prs.length - PR_ROWS_DRAWN} more not drawn</Text>}

        {head('work', 'In work', inWork.length)}
        {!closed.includes('work') && inWork.length === 0 && <Text dimColor>  nothing in work</Text>}
        {!closed.includes('work') && drawn.work.map(i => issueRow('work', i, workState(i, snap)))}
        {!closed.includes('work') && more(drawn.workLeft)}

        {head('issues', search ? `Issues matching "${search}"` : 'Issues', listed.length)}
        {!closed.includes('issues') && (
          <Box>
            <Input
              key="issue-search"
              placeholder="Search all open issues"
              submitLabel="search"
              value={search}
              onSubmit={async value => {
                await update($, query, () => value.trim())
                await refresh($)
              }}
            />
            {search && (
              <Button
                key="issue-clear"
                plain
                label=" Clear"
                onPress={async () => {
                  await update($, query, () => '')
                  await refresh($)
                }}
              />
            )}
          </Box>
        )}
        {!closed.includes('issues') && listed.length === 0 && <Text dimColor>  {search ? 'no matches' : 'none waiting'}</Text>}
        {!closed.includes('issues') &&
          drawn.issues.map(i => issueRow('issues', i, workState(i, snap)))}
        {!closed.includes('issues') && more(drawn.issuesLeft)}
      </Box>
    )
  })
}
