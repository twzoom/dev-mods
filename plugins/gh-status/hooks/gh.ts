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
  open: [],
  branches: [],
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
    mergeState: r.mergeStateStatus ?? '',
    closes: (r.closingIssuesReferences ?? []).map((i: Raw) => i.url),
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

export type MergeStatus = { state: 'ready' | 'waiting' | 'blocked'; reasons: string[] }

/** Whether a PR can be merged: blocked PRs get no Merge button, waiting ones ask for a second look. */
export function mergeStatus(pr: Pr): MergeStatus {
  const blocked: string[] = []
  if (pr.isDraft) blocked.push('draft')
  if (pr.conflicts) blocked.push('conflicts')
  if (pr.checks === 'fail') blocked.push('checks failing')
  if (pr.review === 'CHANGES_REQUESTED') blocked.push('changes requested')
  if (pr.behind) blocked.push('behind base branch')
  if (pr.mergeState === 'BLOCKED') {
    if (pr.review === 'REVIEW_REQUIRED') blocked.push('review required')
    if (pr.checks === 'pending') blocked.push('required checks not finished')
    if (blocked.length === 0) blocked.push('branch protection')
  }
  if (blocked.length) return { state: 'blocked', reasons: blocked }

  const waiting: string[] = []
  if (pr.checks === 'pending') waiting.push('checks running')
  if (pr.mergeState === 'UNKNOWN' || pr.mergeState === '') waiting.push('mergeability not known yet')
  return { state: waiting.length ? 'waiting' : 'ready', reasons: waiting }
}

/** True for branch names such as `42-fix`, `feature/42_fix` or `issue-42`. */
export function isIssueBranch(branch: string, number: number): boolean {
  return new RegExp(`((^|/)${number}([-_]|$)|(^|[-_/])(issue|gh)[-_/]?${number}(?!\\d))`, 'i').test(branch)
}

/** The `merge:*` labels ahead of the others, each group in its own order. */
export function mergeFirst(labels: string[]): string[] {
  const isMerge = (label: string) => label.startsWith('merge:')
  return [...labels.filter(isMerge), ...labels.filter(l => !isMerge(l))]
}

/** Why an issue counts as being in work; empty when nothing says it is. */
export function workSignals(issue: Issue, snap: Pick<Snapshot, 'prs' | 'branches'>, started: number[] = []): string[] {
  const mention = new RegExp(`#${issue.number}\\b`)
  const prs = snap.prs.filter(
    p => p.closes.includes(issue.url) || mention.test(`${p.title} ${p.branch}`) || isIssueBranch(p.branch, issue.number),
  )
  const out = issue.assignees.map(a => `@${a}`)
  out.push(...prs.map(p => `PR #${p.number}`))
  if (prs.length === 0) {
    // `git branch -a` lists a pushed branch twice: as itself and under its remote.
    const branch = snap.branches.find(b => isIssueBranch(b, issue.number))
    if (branch) out.push(`branch ${branch}`)
  }
  if (started.includes(issue.number)) out.push('started here')
  return out
}

export function mergeArgv(number: number, method: string, deleteBranch: boolean): string[] {
  const argv = ['gh', 'pr', 'merge', String(number), `--${method}`]
  if (deleteBranch) argv.push('--delete-branch')
  return argv
}

export type FetchOptions = { ciRuns?: number; query?: string }

const ISSUES_SHOWN = 30
const ISSUES_SCANNED = 100

export function issueArgv(query: string, limit = ISSUES_SHOWN): string[] {
  const argv = ['gh', 'issue', 'list', '--limit', String(limit), '--json', 'number,title,labels,assignees,milestone,url,createdAt']
  return query.trim() ? [...argv, '--search', query.trim()] : argv
}

export async function fetchSnapshot(run: Runner, now: number, opts: FetchOptions = {}): Promise<Snapshot> {
  const repo = await run(['gh', 'repo', 'view', '--json', 'nameWithOwner'])
  if (repo.exitCode !== 0) {
    const msg = (repo.stderr || repo.stdout).trim().split('\n')[0] || 'gh failed'
    return { ...EMPTY, fetchedAt: now, error: msg }
  }
  const query = opts.query?.trim() ?? ''
  const [git, branches, runs, prs, open, found] = await Promise.all([
    run(['git', 'status', '-sb', '--porcelain=v1']),
    run(['git', 'branch', '-a', '--format=%(refname:short)']),
    run(['gh', 'run', 'list', '--limit', String(opts.ciRuns ?? 8), '--json', 'databaseId,workflowName,displayTitle,headBranch,status,conclusion,createdAt,url']),
    run(['gh', 'pr', 'list', '--limit', '30', '--json', 'number,title,author,isDraft,reviewDecision,mergeStateStatus,mergeable,statusCheckRollup,labels,headRefName,url,closingIssuesReferences']),
    run(issueArgv('', ISSUES_SCANNED)),
    query ? run(issueArgv(query)) : undefined,
  ])
  const status = parseGitStatus(git.stdout)

  return {
    repo: json(repo.stdout)?.nameWithOwner ?? '',
    ...status,
    runs: parseRuns(runs.stdout),
    prs: parsePrs(prs.stdout),
    issues: found ? parseIssues(found.stdout) : parseIssues(open.stdout).slice(0, ISSUES_SHOWN),
    open: parseIssues(open.stdout),
    branches: branches.stdout.split('\n').map(b => b.trim()).filter(Boolean),
    fetchedAt: now,
    error: [runs, prs, open, found].find(r => r && r.exitCode !== 0)?.stderr.trim().split('\n')[0] ?? '',
  }
}
