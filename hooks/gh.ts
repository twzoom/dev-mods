import type { Check, Issue, Pr, Run, Snapshot } from '../types'

export type RunResult = { exitCode: number; stdout: string; stderr: string }
export type Runner = (argv: string[]) => Promise<RunResult>

export const EMPTY: Snapshot = {
  repo: '',
  branch: '',
  ahead: 0,
  behind: 0,
  dirty: 0,
  runs: [],
  prs: [],
  issues: [],
  fetchedAt: 0,
  error: '',
}

type Raw = Record<string, any>

function json(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Parses a JSON array; anything else (empty output, an object, bad JSON) is no rows. */
function list(text: string): Raw[] {
  const value = json(text)
  return Array.isArray(value) ? value : []
}

export function rollup(items: Raw[] | undefined): Check {
  if (!items || items.length === 0) return 'none'
  let pending = false
  for (const item of items) {
    const state = String(item.conclusion || item.state || item.status || '').toUpperCase()
    if (['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE', 'ACTION_REQUIRED'].includes(state)) return 'fail'
    if (!['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(state)) pending = true
  }
  return pending ? 'pending' : 'pass'
}

export function parseRuns(text: string): Run[] {
  const rows = list(text)
  return rows.map(r => {
    const state: Run['state'] =
      r.status !== 'completed'
        ? 'pending'
        : ['success', 'neutral', 'skipped'].includes(r.conclusion)
          ? 'pass'
          : 'fail'
    return {
      id: r.databaseId,
      workflow: r.workflowName ?? '',
      title: r.displayTitle ?? '',
      branch: r.headBranch ?? '',
      state,
      createdAt: r.createdAt ?? '',
      url: r.url ?? '',
    }
  })
}

export function parsePrs(text: string): Pr[] {
  const rows = list(text)
  return rows.map(r => ({
    number: r.number,
    title: r.title ?? '',
    author: r.author?.login ?? '',
    isDraft: Boolean(r.isDraft),
    branch: r.headRefName ?? '',
    url: r.url ?? '',
    review: r.reviewDecision ?? '',
    checks: rollup(r.statusCheckRollup),
    conflicts: r.mergeable === 'CONFLICTING' || r.mergeStateStatus === 'DIRTY',
    behind: r.mergeStateStatus === 'BEHIND',
    labels: (r.labels ?? []).map((l: Raw) => l.name),
  }))
}

export function parseIssues(text: string): Issue[] {
  const rows = list(text)
  return rows.map(r => ({
    number: r.number,
    title: r.title ?? '',
    url: r.url ?? '',
    labels: (r.labels ?? []).map((l: Raw) => l.name),
    assignees: (r.assignees ?? []).map((a: Raw) => a.login),
    milestone: r.milestone?.title ?? '',
    createdAt: r.createdAt ?? '',
  }))
}

/** Parses `git status -sb --porcelain=v1`: branch line plus one line per change. */
export function parseGitStatus(text: string): { branch: string; ahead: number; behind: number; dirty: number } {
  const lines = text.split('\n').filter(Boolean)
  const head = (lines[0] ?? '').replace(/^## /, '')
  const branch = head.split('...')[0].replace(/^No commits yet on /, '')
  const ahead = Number(/ahead (\d+)/.exec(head)?.[1] ?? 0)
  const behind = Number(/behind (\d+)/.exec(head)?.[1] ?? 0)
  return { branch, ahead, behind, dirty: Math.max(0, lines.length - 1) }
}

/** Fills `{number}`-style placeholders; unknown ones stay as written. */
export function fillTemplate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (all, key) => (key in values ? String(values[key]) : all))
}

export function ago(iso: string, now: number): string {
  const t = Date.parse(iso)
  if (!t) return ''
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

/** Why a PR should not be merged without a second look; empty when it is clean. */
export function mergeWarnings(pr: Pr): string[] {
  const out: string[] = []
  if (pr.isDraft) out.push('it is a draft')
  if (pr.checks === 'fail') out.push('checks are failing')
  if (pr.checks === 'pending') out.push('checks are still running')
  if (pr.conflicts) out.push('it has merge conflicts')
  if (pr.behind) out.push('it is behind its base branch')
  if (pr.review === 'CHANGES_REQUESTED') out.push('changes were requested')
  return out
}

export function mergeArgv(number: number, method: string, deleteBranch: boolean): string[] {
  const argv = ['gh', 'pr', 'merge', String(number), `--${method}`]
  if (deleteBranch) argv.push('--delete-branch')
  return argv
}

export type FetchOptions = { ciRuns?: number; query?: string }

export function issueArgv(query: string): string[] {
  const argv = ['gh', 'issue', 'list', '--limit', '30', '--json', 'number,title,labels,assignees,milestone,url,createdAt']
  return query.trim() ? [...argv, '--search', query.trim()] : argv
}

export async function fetchSnapshot(run: Runner, now: number, opts: FetchOptions = {}): Promise<Snapshot> {
  const repo = await run(['gh', 'repo', 'view', '--json', 'nameWithOwner'])
  if (repo.exitCode !== 0) {
    const msg = (repo.stderr || repo.stdout).trim().split('\n')[0] || 'gh failed'
    return { ...EMPTY, fetchedAt: now, error: msg }
  }
  const [git, runs, prs, issues] = await Promise.all([
    run(['git', 'status', '-sb', '--porcelain=v1']),
    run(['gh', 'run', 'list', '--limit', String(opts.ciRuns ?? 8), '--json', 'databaseId,workflowName,displayTitle,headBranch,status,conclusion,createdAt,url']),
    run(['gh', 'pr', 'list', '--limit', '30', '--json', 'number,title,author,isDraft,reviewDecision,mergeStateStatus,mergeable,statusCheckRollup,labels,headRefName,url']),
    run(issueArgv(opts.query ?? '')),
  ])
  const status = parseGitStatus(git.stdout)

  return {
    repo: json(repo.stdout)?.nameWithOwner ?? '',
    ...status,
    runs: parseRuns(runs.stdout),
    prs: parsePrs(prs.stdout),
    issues: parseIssues(issues.stdout),
    fetchedAt: now,
    error: [runs, prs, issues].find(r => r.exitCode !== 0)?.stderr.trim().split('\n')[0] ?? '',
  }
}
