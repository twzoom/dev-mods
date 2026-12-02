import { atom, read, update } from 'claude-code'
import type { EngineInterface as Api, Register } from 'claude-code'

import type { Snapshot } from '../types'
import { EMPTY, ago, fetchSnapshot, fillTemplate, mergeArgv, mergeWarnings } from './gh'

const PANE = 'gh-status'
const FAST_MS = 15_000

const snapshot = atom({ plugin: 'gh-status', key: 'snapshot' } as const, EMPTY, { shape: 'snapshot-1' })
const collapsed = atom({ plugin: 'gh-status', key: 'collapsed' } as const, [] as string[], { shape: 'collapsed-1' })
const note = atom({ plugin: 'gh-status', key: 'note' } as const, '', { shape: 'note-1' })
const query = atom({ plugin: 'gh-status', key: 'query' } as const, '', { shape: 'query-1' })

const MARK = { pass: '✓', fail: '✗', pending: '●', none: '·' } as const
const COLOR = { pass: 'green', fail: 'red', pending: 'yellow', none: undefined } as const

// Set by `register` from the plugin's options; read by the helpers below.
const cfg = { ciRuns: 8, refreshMs: 60_000, workPrompt: '', method: 'squash', deleteBranch: true }

const run = ($: Api) => async (argv: string[]) => {
  try {
    return await $.process.run(argv, { timeoutMs: 30_000 })
  } catch (error) {
    return { exitCode: 1, stdout: '', stderr: String(error) }
  }
}

async function refresh($: Api) {
  const next = await fetchSnapshot(run($), await $.clock.now(), { ciRuns: cfg.ciRuns, query: await read($, query) })
  // Keep the last good data when a refresh fails outright.
  const prev = await read($, snapshot)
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

async function startWork($: Api, snap: Snapshot, issue: Snapshot['issues'][number]) {
  const history = await $.session.messages()
  // /clear leaves its own caveat and command rows behind: they aren't real history.
  const real = Array.isArray(history) ? history.filter(m => !/^\s*<(local-command-|command-name>)/.test(m.text ?? '')) : []
  if (real.length > 0) {
    const answer = await $.ui.ask(
      `This session already has history. Start work on #${issue.number} here anyway?`,
      ['Start here', 'Cancel'],
    )
    if (answer !== 'Start here') return
  }
  const text = fillTemplate(cfg.workPrompt, { number: issue.number, title: issue.title, url: issue.url, repo: snap.repo })
  if (!text.trim()) return flash($, 'Work prompt is empty: set workPrompt in the plugin options')
  try {
    // A prompt starting with "/" can't go through prompt.submit: run it as the command.
    const slash = /^\/([^\s/]+)\s*([\s\S]*)$/.exec(text.trim())
    if (slash) {
      try {
        await $.command.run({ command: slash[1], args: slash[2] })
        return
      } catch {
        // Unknown command: fall back to asking the model to use it as a skill.
        await $.prompt.submit({ text: `Use the ${slash[1]} skill: ${slash[2]}`.trim(), asUser: true })
        return
      }
    }
    // asUser: read as the person's own words.
    const result = await $.prompt.submit({ text, asUser: true })
    if (result && 'drop' in result && result.drop) await flash($, `Work prompt was dropped: ${result.drop}`)
  } catch (error) {
    await flash($, `Work failed: ${String(error)}`)
  }
}

async function merge($: Api, pr: Snapshot['prs'][number]) {
  const warnings = mergeWarnings(pr)
  const what = `${cfg.method} merge #${pr.number} "${pr.title}"${cfg.deleteBranch ? ' and delete its branch' : ''}`
  const question = warnings.length
    ? `Warning: ${warnings.join(', ')}. Really ${what}?`
    : `${what[0].toUpperCase()}${what.slice(1)}?`
  const answer = await $.ui.ask(question, [warnings.length ? 'Merge anyway' : 'Merge', 'Cancel'])
  if (!answer.startsWith('Merge')) return

  await flash($, `Merging #${pr.number}…`)
  const result = await run($)(mergeArgv(pr.number, cfg.method, cfg.deleteBranch))
  // gh can merge remotely and still fail to tidy a local branch: ask GitHub.
  const state = await run($)(['gh', 'pr', 'view', String(pr.number), '--json', 'state', '-q', '.state'])
  if (state.stdout.trim() === 'MERGED') await flash($, `Merged #${pr.number}`)
  else await flash($, `Merge of #${pr.number} failed: ${(result.stderr || result.stdout).trim().split('\n')[0]}`)
  await refresh($)
}

export const register: Register = (on, options) => {
  cfg.ciRuns = Math.min(30, Math.max(1, Number(options.ciRuns ?? 8)))
  cfg.refreshMs = Math.max(15, Number(options.refreshSeconds ?? 60)) * 1000
  cfg.workPrompt = String(options.workPrompt ?? 'Work GitHub issue #{number} ({title}): {url}')
  cfg.method = String(options.mergeMethod ?? 'squash')
  cfg.deleteBranch = options.deleteBranch !== false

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
      const isRunning = snap.runs.some(r => r.state === 'pending')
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
    if (/\b(git\s+(push|merge|pull)|gh\s|pr_flow)/.test(String((e as { command?: string }).command ?? ''))) void refresh($)

    return ran
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const search = await read($, query)
    const snap = await read($, snapshot)
    const closed = await read($, collapsed)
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
      <Button key={`sec-${id}`} plain label={`${closed.includes(id) ? '▸' : '▾'} ${label} (${count})`} onPress={() => toggle($, id)} />
    )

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
        {snap.error && <Text color="yellow" wrap="truncate-end">{snap.error}</Text>}
        {message && <Text dimColor wrap="truncate-end">{message}</Text>}
        <Button key="refresh" plain label="↻ Refresh" onPress={() => refresh($)} />

        {head('ci', 'CI', snap.runs.length)}
        {!closed.includes('ci') &&
          snap.runs.map(r => (
            <Box key={`run-${r.id}`}>
              <Button key={`run-${r.id}`} plain label={MARK[r.state]} onPress={() => openWeb($, 'run', r.id)} />
              <Text color={COLOR[r.state]} wrap="truncate-end">
                {' '}{r.workflow} <Text dimColor>{r.branch} {ago(r.createdAt, now)}</Text>
              </Text>
            </Box>
          ))}

        {head('prs', 'Pull requests', snap.prs.length)}
        {!closed.includes('prs') && snap.prs.length === 0 && <Text dimColor>  none open</Text>}
        {!closed.includes('prs') &&
          snap.prs.map(pr => (
            <Box key={`pr-${pr.number}`} flexDirection="column">
              <Text wrap="truncate-end">
                <Text color={COLOR[pr.checks]}>{MARK[pr.checks]}</Text> #{pr.number} {pr.isDraft ? '[draft] ' : ''}
                {pr.title}
                {pr.branch === snap.branch ? ' ◀' : ''}
              </Text>
              <Box>
                <Text dimColor wrap="truncate-end">  {[pr.conflicts && 'conflicts', pr.behind && 'behind', ...pr.labels].filter(Boolean).join(' · ')} </Text>
                <Button key={`merge-${pr.number}`} plain label="Merge" onPress={() => merge($, pr)} />
                <Text> </Text>
                <Button key={`pro-${pr.number}`} plain dimColor label="Link" onPress={() => openWeb($, 'pr', pr.number)} />
              </Box>
            </Box>
          ))}

        {head('issues', search ? `Issues matching "${search}"` : 'Issues', snap.issues.length)}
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
        {!closed.includes('issues') && snap.issues.length === 0 && <Text dimColor>  none open</Text>}
        {!closed.includes('issues') &&
          snap.issues.map(i => {
            const pr = snap.prs.find(p => new RegExp(`#${i.number}\\b`).test(`${p.title} ${p.branch}`))

            return (
              <Box key={`issue-${i.number}`} flexDirection="column">
                <Text wrap="truncate-end">#{i.number} {i.title}{pr ? ` → PR #${pr.number}` : ''}</Text>
                <Box>
                  <Text dimColor wrap="truncate-end">  {[i.milestone && `⚑ ${i.milestone}`, ...i.labels].filter(Boolean).join(" · ")} </Text>
                  <Button key={`work-${i.number}`} plain label="Work" onPress={() => startWork($, snap, i)} />
                  <Text> </Text>
                  <Button key={`io-${i.number}`} plain dimColor label="Link" onPress={() => openWeb($, 'issue', i.number)} />
                </Box>
              </Box>
            )
          })}
      </Box>
    )
  })
}
