import type { Check, Issue, Pr, Run, Snapshot } from '../types'

export type RunResult = { exitCode: number; stdout: string; stderr: string; isStdoutTruncated?: boolean }
export type Runner = (argv: string[]) => Promise<RunResult>

export const DEFAULTS = {
  workPrompt: 'Work GitHub issue #{number}: {url}',
  resumePrompt: 'Resume GitHub issue #{number}: {url}',
  planPrompt: "Plan GitHub issue #{number}: {url}. Write the plan only; don't start the work.",
  ciRuns: 8,
  refreshSeconds: 60,
  mergeMethod: 'squash',
  deleteBranch: true,
}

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
  hasStatuses: false,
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
      status: r.status ?? '',
      startedAt: r.startedAt ?? '',
      updatedAt: r.updatedAt ?? '',
      url: r.url ?? '',
    }
  })
}

/** Convert REST workflow runs to the shared CLI representation. */
export function restRuns(rows: Raw[]): Run[] {
  return parseRuns(JSON.stringify(rows.map(r => ({
    databaseId: r.id, workflowName: r.name, displayTitle: r.display_title,
    headBranch: r.head_branch, status: r.status, conclusion: r.conclusion,
    createdAt: r.created_at, startedAt: r.run_started_at, updatedAt: r.updated_at, url: r.html_url,
  }))))
}

/** Convert GraphQL connection nodes to the shared pull request representation. */
export function graphPrs(rows: Raw[]): Pr[] {
  return parsePrs(JSON.stringify(rows.map(r => ({
    ...r, labels: r.labels.nodes, closingIssuesReferences: r.closingIssuesReferences.nodes,
    statusCheckRollup: r.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [],
  }))))
}

const DASHBOARD_PRS = `query($owner:String!, $name:String!, $cursor:String) {
  repository(owner:$owner,name:$name) { defaultBranchRef { name } pullRequests(first:50,states:OPEN,after:$cursor) {
    pageInfo { hasNextPage endCursor }
    nodes { id number title author { login } isDraft reviewDecision mergeStateStatus mergeable
      isCrossRepository baseRefName headRefName headRefOid url updatedAt labels(first:100) { nodes { name } }
      closingIssuesReferences(first:100) { nodes { url } }
      commits(last:1) { nodes { commit { statusCheckRollup { contexts(first:100) { nodes {
        ... on CheckRun { name status conclusion } ... on StatusContext { context state }
      } } } } } }
    }
  } }
}`
const DASHBOARD_CHECKS = `query($ids:[ID!]!) { nodes(ids:$ids) { id __typename
  ... on CheckSuite { status conclusion }
  ... on PullRequest { commits(last:1) { nodes { commit { statusCheckRollup { state contexts(first:100) { nodes {
    ... on CheckRun { status conclusion } ... on StatusContext { state }
  } } } } } } }
} }`

export function githubApiArgv(host: string, endpoint: string, fields: string[] = [], etag?: string): string[] {
  return ['gh', 'api', '--hostname', host, '--include', endpoint, ...fields,
    ...(etag ? ['-H', `If-None-Match: ${etag}`] : [])]
}

export function dashboardPrFields(owner: string, name: string, cursor?: string): string[] {
  return ['-f', `query=${DASHBOARD_PRS}`, '-f', `owner=${owner}`, '-f', `name=${name}`,
    ...(cursor ? ['-f', `cursor=${cursor}`] : [])]
}

export function dashboardCheckFields(ids: string[]): string[] {
  return ['-f', `query=${DASHBOARD_CHECKS}`, ...ids.flatMap(id => ['-f', `ids[]=${id}`])]
}

const runStatuses = ['queued', 'requested', 'waiting', 'pending', 'in_progress', 'completed']
const nodeId = (id: unknown): id is string => typeof id === 'string' && /^[\w+/=-]+$/.test(id)
const strings = (row: Raw, fields: string[]) => fields.every(key => typeof row[key] === 'string')

export function validateRestRuns(body: Raw): void {
  if (!Array.isArray(body?.workflow_runs) || body.workflow_runs.some(r => !r || !Number.isInteger(r.id) ||
      !runStatuses.includes(r.status) || !strings(r, ['name', 'display_title', 'created_at', 'updated_at', 'html_url']) ||
      (r.status === 'completed' ? typeof r.conclusion !== 'string' : !nodeId(r.check_suite_node_id))))
    throw Error('Invalid runs')
}

export function validateRestIssues(body: unknown): void {
  if (!Array.isArray(body) || body.some(r => !r || !Number.isInteger(r.number) ||
      !strings(r, ['title', 'html_url', 'created_at', 'updated_at']) || !Array.isArray(r.labels) || !Array.isArray(r.assignees)))
    throw Error('Invalid issues')
}

export function dashboardPrPage(data: Raw) {
  const connection = data?.repository?.pullRequests
  if (!Array.isArray(connection?.nodes) || typeof connection.pageInfo?.hasNextPage !== 'boolean' ||
    connection.nodes.some((r: Raw) => !r || !Number.isInteger(r.number) || !nodeId(r.id) ||
      !strings(r, ['title', 'headRefName', 'headRefOid', 'url', 'updatedAt', 'mergeStateStatus', 'mergeable']) ||
      typeof r.isDraft !== 'boolean' || typeof r.isCrossRepository !== 'boolean' ||
      !Array.isArray(r.labels?.nodes) || !Array.isArray(r.closingIssuesReferences?.nodes) || !Array.isArray(r.commits?.nodes)))
    throw Error('Invalid PRs')
  return connection as { nodes: Raw[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
}

/** The repository's default branch from a dashboard PR page, or '' when GitHub names none. */
export function dashboardDefaultBranch(data: Raw): string {
  const name = data?.repository?.defaultBranchRef?.name
  return typeof name === 'string' ? name : ''
}

function pendingContexts(row: Raw): boolean {
  const checks = row.commits?.nodes[0]?.commit.statusCheckRollup
  return checks != null && (['PENDING', 'EXPECTED'].includes(checks.state) ||
    checks.contexts?.nodes.some((check: Raw) => rollup([check]) === 'pending'))
}

export function dashboardPending(runs: Raw[], prs: Raw[]): string[] {
  return [...new Set([...runs.filter(r => r.status !== 'completed').map(r => r.check_suite_node_id),
    ...prs.filter(pendingContexts).map(r => r.id)])]
}

export function dashboardChecksPending(data: Raw, ids: string[]): boolean {
  if (!Array.isArray(data?.nodes) || data.nodes.length !== ids.length || data.nodes.some((node: Raw, i: number) =>
    !node || node.id !== ids[i] || (node.__typename === 'CheckSuite' ? !runStatuses.includes(String(node.status).toLowerCase()) :
      node.__typename !== 'PullRequest' || !Array.isArray(node.commits?.nodes) || !node.commits.nodes.length)))
    throw Error('Invalid checks')
  return data.nodes.some((node: Raw) => node.__typename === 'CheckSuite' ? node.status !== 'COMPLETED' : pendingContexts(node))
}

export function parsePrs(text: string): Pr[] {
  const rows = list(text)
  return rows.map(r => ({
    number: r.number,
    updatedAt: r.updatedAt ?? '',
    title: r.title ?? '',
    author: r.author?.login ?? '',
    isDraft: Boolean(r.isDraft),
    head: r.headRefOid ?? '',
    branch: r.headRefName ?? '',
    base: r.baseRefName,
    url: r.url ?? '',
    review: r.reviewDecision ?? '',
    checks: rollup(r.statusCheckRollup),
    fork: Boolean(r.isCrossRepository),
    failures: (r.statusCheckRollup ?? []).filter((c: Raw) => rollup([c]) === 'fail')
      .map((c: Raw) => c.name || c.context || 'CI'),
    conflicts: r.mergeable === 'CONFLICTING' || r.mergeStateStatus === 'DIRTY',
    behind: r.mergeStateStatus === 'BEHIND',
    mergeState: r.mergeStateStatus ?? '',
    closes: (r.closingIssuesReferences ?? []).map((i: Raw) => i.url),
    labels: (r.labels ?? []).map((l: Raw) => l.name),
  }))
}

export function failedIssue(pr: Pr, snap: Snapshot): Issue | undefined {
  if (snap.error || pr.checks !== 'fail') return undefined
  const matches = snap.open.filter(i => (i.url && pr.closes.includes(i.url)) || (!pr.fork && pr.branch.startsWith('issue/' + i.number + '-')))
  return matches.length === 1 ? matches[0] : undefined
}

export function parseIssues(text: string): Issue[] {
  const rows = list(text)
  return rows.map(r => ({
    number: r.number,
    updatedAt: r.updatedAt ?? '',
    title: r.title ?? '',
    url: r.url ?? '',
    labels: (r.labels ?? []).map((l: Raw) => l.name),
    assignees: (r.assignees ?? []).map((a: Raw) => a.login),
    milestone: r.milestone?.title ?? '',
    createdAt: r.createdAt ?? '',
    status: '',
  }))
}

/** Parses the lines of `openIssuesArgv`: one REST issue per line. */
export function parseOpenIssues(text: string): { issues: Issue[]; hasStatuses: boolean } {
  const rows: Raw[] = text
    .split('\n')
    .map(line => json(line))
    .filter(r => typeof r?.number === 'number')
  // REST names: `url` there is the API address.
  const issues = parseIssues(JSON.stringify(rows.map(r => ({ ...r, url: r.html_url, createdAt: r.created_at, updatedAt: r.updated_at })))).map(
    (issue, i) => ({ ...issue, status: String(rows[i]!.status?.name ?? '') }),
  )
  // A repository with statuses has the key on every issue, maybe null.
  return { issues, hasStatuses: rows.some(r => 'status' in r) }
}

/** Parses `git status -sb --porcelain=v1`: branch line plus one line per change. */
export function parseGitStatus(text: string): { branch: string; ahead: number; behind: number; dirty: number } {
  const lines = text.split('\n').filter(Boolean)
  const head = (lines[0] ?? '').replace(/^## /, '')
  const branch = head.split('...')[0]!.replace(/^No commits yet on /, '')
  const ahead = Number(/ahead (\d+)/.exec(head)?.[1] ?? 0)
  const behind = Number(/behind (\d+)/.exec(head)?.[1] ?? 0)
  return { branch, ahead, behind, dirty: Math.max(0, lines.length - 1) }
}

/** Fills `{number}`-style placeholders; unknown ones stay as written. */
export function fillTemplate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (all, key) => (key in values ? String(values[key]) : all))
}

/**
 * The string options a settings file's `pluginConfigs` sets for this plugin, under any `gh-status@<marketplace>` key.
 * Claude Code hands the mod only the user-level options, so a project's own come from here.
 */
export function ownOptions(pluginConfigs: unknown): Record<string, string> {
  const found: Record<string, string> = {}
  if (!pluginConfigs || typeof pluginConfigs !== 'object') return found
  for (const [id, config] of Object.entries(pluginConfigs)) {
    if (!id.startsWith('gh-status@')) continue
    const options = (config as { options?: unknown } | null)?.options
    if (!options || typeof options !== 'object') continue
    for (const [key, value] of Object.entries(options)) if (typeof value === 'string') found[key] = value
  }
  return found
}

/** Whether the settings turn a plugin off: an entry set to false and none set to true. */
export function isPluginOff(plugin: string, enabledPlugins: unknown): boolean {
  if (!enabledPlugins || typeof enabledPlugins !== 'object') return false
  const values = Object.entries(enabledPlugins).filter(([id]) => id.startsWith(`${plugin}@`)).map(([, isOn]) => isOn)
  return values.includes(false) && !values.includes(true)
}

/** The plugin a `/plugin:skill` command name points at, or '' for a plain command. */
export function commandPlugin(command: string): string {
  const at = command.indexOf(':')
  return at > 0 ? command.slice(0, at) : ''
}

/** Whether a plugin's command can run: the session lists it, or a `plugin@<marketplace>` key is on in `enabledPlugins`. */
export function canRun(command: string, listed: readonly { name: string }[], enabledPlugins: unknown): boolean {
  const plugin = commandPlugin(command)
  if (!plugin || listed.some(c => c.name === command)) return true
  if (!enabledPlugins || typeof enabledPlugins !== 'object') return false
  return Object.entries(enabledPlugins).some(([id, isOn]) => id.startsWith(`${plugin}@`) && isOn === true)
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

/** Timing uses the workflow start, excluding time spent waiting in the queue. */
export function runTiming(run: Run, now: number): string {
  if (['queued', 'requested', 'waiting', 'pending'].includes(run.status ?? '')) return 'queued'
  if (run.status !== 'in_progress' && run.status !== 'completed') return 'timing unknown'
  const start = Date.parse(run.startedAt ?? '')
  if (!Number.isFinite(start) || start <= 0 || start > now) return 'timing unknown'
  const age = 'started ' + ago(run.startedAt!, now) + ' ago'
  const end = run.status === 'completed' ? Date.parse(run.updatedAt ?? '') : now
  if (!Number.isFinite(end) || end < start || end > now) return age + ' · duration unknown'
  const seconds = Math.floor((end - start) / 1000)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  const duration = [hours ? hours + 'h' : '', minutes ? minutes + 'm' : '', seconds % 60 + 's'].filter(Boolean).join(' ')
  return age + ' · ' + (run.status === 'completed' ? 'ran ' : 'running ') + duration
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

const IN_WORK = ['in progress', 'in review']

export type WorkState = { inWork: boolean; notes: string[] }

/**
 * Whether an issue is in work, and what to note on its row. Where the repository has issue statuses the status alone
 * decides; elsewhere a PR, an issue branch or a Work press does. An assignee never does.
 */
export function workState(
  issue: Issue,
  snap: Pick<Snapshot, 'prs' | 'branches' | 'hasStatuses'>,
  started: number[] = [],
): WorkState {
  const mention = new RegExp(`#${issue.number}\\b`)
  const prs = snap.prs.filter(
    p => p.closes.includes(issue.url) || mention.test(`${p.title} ${p.branch}`) || isIssueBranch(p.branch, issue.number),
  )
  const signals = prs.map(p => `PR #${p.number}`)
  if (prs.length === 0) {
    // `git branch -a` lists a pushed branch twice: as itself and under its remote.
    const branch = snap.branches.find(b => isIssueBranch(b, issue.number))
    if (branch) signals.push(`branch ${branch}`)
  }
  if (started.includes(issue.number)) signals.push('started here')
  const inWork = snap.hasStatuses ? IN_WORK.includes(issue.status.toLowerCase()) : signals.length > 0
  const status = inWork && snap.hasStatuses ? [issue.status] : []
  const who = inWork ? issue.assignees.map(a => `@${a}`) : []
  return { inWork, notes: [...status, ...who, ...signals] }
}

/** With `head`, GitHub refuses the merge when the PR has moved on from that commit. */
export function mergeArgv(number: number, method: string, deleteBranch: boolean, head?: string): string[] {
  const argv = ['gh', 'pr', 'merge', String(number), `--${method}`]
  if (deleteBranch) argv.push('--delete-branch')
  if (head) argv.push('--match-head-commit', head)
  return argv
}

/** The confirmation every Merge button asks, or why the PR can't be merged. */
export function mergeQuestion(pr: Pr, method: string, deleteBranch: boolean):
  { question: string; answer: 'Merge' | 'Merge anyway' } | { blocked: string } {
  const { state, reasons } = mergeStatus(pr)
  if (state === 'blocked') return { blocked: `#${pr.number} is blocked: ${reasons.join(', ')}` }
  const what = `${method} merge #${pr.number} "${pr.title}"${deleteBranch ? ' and delete its branch' : ''}`
  return reasons.length
    ? { question: `Warning: ${reasons.join(', ')}. Really ${what}?`, answer: 'Merge anyway' }
    : { question: `${what[0]!.toUpperCase()}${what.slice(1)}?`, answer: 'Merge' }
}

/** Merges a confirmed PR and reports what GitHub says happened. */
export async function mergePr(run: Runner, number: number, method: string, deleteBranch: boolean, head?: string):
  Promise<{ merged: boolean; message: string }> {
  const result = await run(mergeArgv(number, method, deleteBranch, head))
  // gh can merge remotely and still fail to tidy a local branch: ask GitHub.
  const state = await run(['gh', 'pr', 'view', String(number), '--json', 'state', '-q', '.state'])
  if (state.stdout.trim() === 'MERGED') return { merged: true, message: `Merged #${number}` }
  return { merged: false, message: `Merge of #${number} failed: ${(result.stderr || result.stdout).trim().split('\n')[0]}` }
}

export type FetchOptions = { ciRuns?: number; prLimit?: number; query?: string; pane?: { previous: string[]; repo?: string } }

// GitHub search returns no more than this.
const SEARCH_LIMIT = 1000
export const PR_ROWS_DRAWN = 30
// gh paginates until the requested limit or the last open PR. Avoid cutting candidates before sorting.
const ALL_PRS = 2_147_483_647
// Check rollups carry URLs and timestamps that the pane never uses. Reduce output before it reaches the runner.
const PRS_JQ = 'map(.statusCheckRollup |= ((. // []) | map({name,context,status,state,conclusion})) | .labels |= map({name}) | .closingIssuesReferences |= map({url}) | .author |= {login})'

export function searchArgv(query: string): string[] {
  const fields = 'number,title,labels,assignees,milestone,url,createdAt,updatedAt'
  return ['gh', 'issue', 'list', '--limit', String(SEARCH_LIMIT), '--json', fields, '--search', query.trim()]
}

// Drops pull requests and trims the nested objects (the output has a size limit). Keys stay as they are: an absent
// `status` must stay absent.
const OPEN_ISSUES_JQ = [
  '.[] | select(has("pull_request") | not)',
  'with_entries(select(.key | IN("number","title","html_url","labels","assignees","milestone","created_at","updated_at","status")))',
  '.labels |= map({name}) | .assignees |= map({login}) | .milestone |= (if . then {title} else . end)',
].join(' | ')

// A pane tree over the engine's 20,000 nodes is refused whole, and text past 100,000 characters is cut.
export const ROWS_DRAWN = 500

/** Sort a copy so refresh and other sections retain their original rows. */
export function sortedRows<T extends { number: number; updatedAt?: string }>(rows: T[], recent = false): T[] {
  return [...rows].sort((a, b) => {
    const time = recent ? (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0) : 0
    return time || a.number - b.number
  })
}

/** The rows the pane draws of both issue lists, In work first, and how many are left out of each. */
export function drawnRows<T>(inWork: T[], listed: T[], budget = ROWS_DRAWN) {
  const work = inWork.slice(0, budget)
  const issues = listed.slice(0, budget - work.length)
  return { work, issues, workLeft: inWork.length - work.length, issuesLeft: listed.length - issues.length }
}

/** All open issues from the REST API: `gh issue list` can't tell an issue's status. */
export function openIssuesArgv(host: string, repo: string): string[] {
  return ['gh', 'api', '--hostname', host, '--paginate', `repos/${repo}/issues?state=open&per_page=100`, '--jq', OPEN_ISSUES_JQ]
}

export async function fetchSnapshot(run: Runner, now: number, opts: FetchOptions = {}): Promise<Snapshot> {
  const repo = await run(['gh', 'repo', 'view', '--json', 'nameWithOwner,url'])
  if (repo.exitCode !== 0) {
    const msg = (repo.stderr || repo.stdout).trim().split('\n')[0] || 'gh failed'
    return { ...EMPTY, fetchedAt: now, error: msg }
  }
  const view = json(repo.stdout)
  const name: string = view?.nameWithOwner ?? ''
  const host = /^https?:\/\/([^/]+)/.exec(view?.url ?? '')?.[1] ?? 'github.com'
  const query = opts.query?.trim() ?? ''
  const [git, branches, runs, prs, open, found] = await Promise.all([
    run(['git', 'status', '-sb', '--porcelain=v1']),
    run(['git', 'branch', '-a', '--format=%(refname:short)']),
    run(['gh', 'run', 'list', '--limit', String(opts.ciRuns ?? DEFAULTS.ciRuns), '--json', 'databaseId,workflowName,displayTitle,headBranch,status,conclusion,createdAt,startedAt,updatedAt,url']),
    run(['gh', 'pr', 'list', '--limit', String(opts.prLimit ?? ALL_PRS), '--json', 'number,title,author,isDraft,reviewDecision,mergeStateStatus,mergeable,isCrossRepository,statusCheckRollup,labels,headRefName,headRefOid,url,updatedAt,closingIssuesReferences', '--jq', PRS_JQ]),
    run(openIssuesArgv(host, name)),
    query ? run(searchArgv(query)) : undefined,
  ])
  if (prs.isStdoutTruncated) {
    return { ...EMPTY, fetchedAt: now, error: 'Too many open pull requests: refresh output was truncated' }
  }
  const status = parseGitStatus(git.stdout)
  const all = parseOpenIssues(open.stdout)
  // Search results carry no status: take the open list's entry.
  const matches = found && parseIssues(found.stdout).map(i => all.issues.find(o => o.number === i.number) ?? i)

  const snap: Snapshot = {
    repo: name,
    ...status,
    runs: parseRuns(runs.stdout),
    prs: parsePrs(prs.stdout),
    issues: matches ?? all.issues,
    open: all.issues,
    hasStatuses: all.hasStatuses,
    branches: branches.stdout.split('\n').map(b => b.trim()).filter(Boolean),
    fetchedAt: now,
    error:
      [runs, prs, open, found].find(r => r && r.exitCode !== 0)?.stderr.trim().split('\n')[0] ??
      (open.isStdoutTruncated ? 'Too many open issues: the oldest are missing' : ''),
  }
  if (opts.pane && ![git, branches, runs, prs, open, found].some(r => r && (r.exitCode || r.isStdoutTruncated))) {
    await loadTiers(run, snap)
    snap.cleanup = await cleanupMerged(run, snap, opts.pane.repo && opts.pane.repo !== name ? [] : opts.pane.previous)
  }
  return snap
}

// Use the installed script on both platforms. execFile cannot launch a Windows .cmd.
// Isolate Python from the checkout and ignore an inherited worktree project directory.
const LAUNCH = [
  'import json,os,runpy,sys,subprocess',
  'from pathlib import Path',
  'os.environ.pop("CLAUDE_PROJECT_DIR",None)',
  'os.environ.pop("GH_REPO",None)',
  'root=Path(subprocess.check_output(["git","rev-parse","--path-format=absolute","--git-common-dir"],encoding="utf-8").strip()).parent',
  'os.chdir(root)',
  'homes=[Path(os.getenv(k,Path.home()/d)) for k,d in [("CODEX_HOME",".codex"),("CLAUDE_CONFIG_DIR",".claude")]]',
  'dirs=[Path(p).parent for p in os.get_exec_path() if Path(p).is_absolute() and Path(p).name=="bin"]',
  'if sys.argv[1] in ("coding","session") and "claude" in sys.argv: homes.reverse()',
  'for home in homes:',
  '    cache=home/"plugins/cache/claude-mods/py-flow"',
  '    dirs.extend(sorted((d for d in cache.glob("*") if all(x.isdigit() for x in d.name.split("."))),key=lambda d:tuple(map(int,d.name.split("."))),reverse=True))',
  'for d in dirs:',
  '    script=(d/"scripts/pr_flow.py").resolve()',
  '    if script.is_relative_to(root.resolve()) or not script.is_file() or not (d/"bin/pr-flow").is_file(): continue',
  '    manifest=d/".claude-plugin/plugin.json"',
  '    if not manifest.is_file(): continue',
  '    info=json.loads(manifest.read_bytes())',
  '    if info.get("name")!="py-flow" or tuple(map(int,info["version"].split(".")))<(0,20,1): continue',
  '    if sys.argv[1]!="cleanup" and tuple(map(int,info["version"].split(".")))<(0,24,0): continue',
  '    sys.argv[0]=str(script)',
  '    runpy.run_path(str(script),run_name="__main__")',
  '    break',
  'else: print("Install py-flow 0.20.1+ to clean merged issues")',
].join('\n')

export function cleanupArgv(number: number, url: string, sha: string): string[] {
  return ['uv', 'run', '--no-project', '--python', '>=3.14', 'python', '-I', '-c', LAUNCH,
    'cleanup', String(number), '--merged', url, sha]
}

/** gh could not answer, so whether the branch has a merged pull request is unknown. */
export class GhFailed extends Error {}

/** The one merged pull request of a branch of `repo`, when it has no other merged or open one. */
export async function mergedPr(run: Runner, repo: string, branch: string):
  Promise<{ number: number; url: string; head: string } | undefined> {
  const response = await run(['gh','pr','list','--head',branch,'--state','all','--json',
    'number,url,state,isCrossRepository,headRefName,headRefOid'])
  if (response.exitCode || response.isStdoutTruncated) throw new GhFailed('GitHub could not be asked')
  const rows = list(response.stdout).filter(r => r.isCrossRepository === false && r.headRefName === branch)
  const [pr, other] = rows.filter(r => r.state === 'MERGED')
  if (!pr || other || rows.some(r => r.state === 'OPEN') || !/^[a-f0-9]{40}$/.test(pr.headRefOid) ||
      !Number.isSafeInteger(pr.number) ||
      !String(pr.url).toLowerCase().endsWith('/' + repo.toLowerCase() + '/pull/' + pr.number)) return
  return { number: pr.number, url: pr.url, head: pr.headRefOid }
}

/** Live panes only. The installed command owns the durable, cross-process claim. */
export async function cleanupMerged(run: Runner, snap: Snapshot, previous: string[] = []): Promise<string[]> {
  if (snap.error || !snap.repo) return previous
  const results = [...previous]
  const heads = snap.branches.filter(b => /^issue\/[1-9]\d*-/.test(b))
  for (const branch of heads) {
    const number = Number(branch.split('/')[1]!.split('-')[0])
    if (heads.filter(b => b.startsWith('issue/' + number + '-')).length !== 1 ||
        snap.prs.some(p => p.branch === branch)) continue
    try {
      let pr
      try {
        pr = await mergedPr(run, snap.repo, branch)
      } catch (error) {
        if (error instanceof GhFailed) continue
        throw error
      }
      if (!pr) continue
      const prefix = 'PR #' + pr.number + ': '
      if (results.some(line => line.startsWith(prefix))) continue
      const result = await run(cleanupArgv(number, pr.url, pr.head))
      const message = result.exitCode ? 'Cleanup unavailable. Check py-flow and origin.' : result.stdout.trim()
      const line = prefix + message.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300)
      const index = results.findIndex(s => s.startsWith(prefix))
      if (index < 0) results.push(line)
      else results[index] = line
    } catch {
      return [...new Set([...results, '#' + number + ': cleanup unavailable. Check gh, uv and py-flow.'])]
    }
  }
  return results
}


function flow(...args: string[]) {
  return ['uv','run','--no-project','--python','>=3.14','python','-I','-c',LAUNCH,...args]
}

/** Adds py-flow's tier and plan state to the open issues, where py-flow is installed. */
export async function loadTiers(run: Runner, snap: Pick<Snapshot, 'open' | 'repo'>) {
  if (!snap.open.length) return
  try {
    const result = await run(flow('tiers', '--numbers', snap.open.slice(0, 1000).map(i => i.number).join(',')))
    if (result.exitCode || result.isStdoutTruncated) return
    const rows = json(result.stdout)
    if (rows?.repo !== snap.repo) return
    for (const issue of snap.open) {
      const row = rows.issues?.[issue.number]
      if (row && typeof row === 'object') issue.coding = row
    }
  } catch { /* Keep issues visible even without py-flow. */ }
}

export function tierText(issue: Issue) {
  const labels = issue.labels.map(l => l.toLowerCase()).filter(l => /^model:(balanced(\+plan)?|strongest|workhorse|frontier)$/.test(l))
  const label = labels.length === 1 ? labels[0] : ''
  const row = issue.coding
  const plan = row?.plan === 'planned' ? ' · planned' : row?.plan === 'resume' ? ' · resume' : ''
  const tier = row?.tier || (label === 'model:strongest' ? 'strongest' : label?.startsWith('model:balanced') ? 'balanced' : '')
  return (tier || 'choose tier') + plan
}

export type Preview = {
  number: number; repo: string; host: 'codex' | 'claude'; key: string
  status: string; ready: boolean; choices: {model:string; effort:string; tier:string}[]
}

export function optionsFor(p: Preview) {
  return p.choices.map((c, i) => (i ? 'Once' : 'Launch') + ' · ' + c.model + ' / ' + c.effort)
}

/** A confirmed launch is only pending: nothing here sees the new session start. */
export type Receipt = {
  pending: true; message?: string
  /** In the background: the Claude session that started, or the Codex thread the caller must start. */
  session?: string; thread?: CodexThread
}

export type CodexThread = { cwd: string; model: string; effort: string; prompt: string; name: string }
/** What a session without an issue runs on. The CLI uses its own for what is missing. */
export type SessionChoice = { model?: string; effort?: string }
/** A thread without an issue. Without a prompt it waits for its first message. py-flow 0.38 adds `instructions`, which stand beside the prompt. */
export type SessionThread = Pick<CodexThread, 'cwd' | 'prompt' | 'name'> & SessionChoice & { instructions?: string }
/** What py-flow takes as a model and an effort. */
export const MODEL = /^[a-zA-Z0-9][\w./:[\]-]*$/, EFFORT = /^[a-z]+$/

export type Confirmation = {
  action: 'work' | 'resume' | 'plan'; key: string; choice: number; context?: string; workflow?: 'prompt' | 'off'
  /** Start without a window. Needs py-flow 0.27. */
  background?: boolean
}

function isThread(value: Raw): value is CodexThread {
  return ['cwd', 'model', 'effort', 'prompt', 'name'].every(key => typeof value?.[key] === 'string' && value[key])
}

/** A confirmation carries only an index and snapshot key. py-flow resolves both settings again. */
export async function coding(run: Runner, repo: string, number: number, host: Preview['host']): Promise<Preview>
export async function coding(run: Runner, repo: string, number: number, host: Preview['host'], confirm: Confirmation): Promise<Receipt>
export async function coding(run: Runner, repo: string, number: number, host: Preview['host'], confirm?: Confirmation): Promise<Preview | Receipt> {
  if (!Number.isSafeInteger(number) || number <= 0 || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error('Invalid issue')
  const args = ['coding', String(number), '--host', host, '--repo', repo]
  if (confirm) {
    if (!['work','resume','plan'].includes(confirm.action) || !/^[a-f0-9]{64}$/.test(confirm.key) ||
      !Number.isSafeInteger(confirm.choice) || confirm.choice < 0) throw Error('Invalid selection')
    if (confirm.workflow) args.push('--workflow', confirm.workflow)
    if (confirm.background) args.push('--background')
    args.push('--launch', confirm.action, '--choice', String(confirm.choice), '--expect', confirm.key, '--context=' + (confirm.context ?? ''))
  }
  const result = await run(flow(...args))
  const data = json(result.stdout)
  if (!result.exitCode && !result.isStdoutTruncated) {
    if (confirm && data?.pending === true &&
      (data.message === undefined || typeof data.message === 'string') &&
      (!confirm.background || (host === 'claude' ? /^[a-f0-9]{8}$/.test(data.session) : isThread(data.thread))))
      return { pending: true, ...(typeof data.message === 'string' ? { message: data.message } : {}),
        ...(!confirm.background ? {} : host === 'claude' ? { session: data.session } : { thread: data.thread }) }
    if (!confirm && data?.repo === repo && data.number === number && data.host === host &&
      /^[a-f0-9]{64}$/.test(data.key) && Array.isArray(data.choices) && data.choices.length &&
      data.choices.every((c: Raw) => typeof c.model === 'string' && typeof c.effort === 'string' && c.model && c.effort)) return data
  }
  throw Error('Refresh the issue and retry. Check py-flow 0.24+ (0.24.2+ for your own prompts or with py-flow off), model settings and CLI installation.')
}

/**
 * Starts a session without an issue or a window. `prompt` is sent as it is and `context` follows it. Needs py-flow 0.36,
 * and 0.37 for a model or an effort.
 */
export async function session(run: Runner, repo: string, host: Preview['host'], prompt: string, context = '',
  { model, effort }: SessionChoice = {}): Promise<{ session?: string; thread?: SessionThread }> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error('Invalid repository')
  if ((model && !MODEL.test(model)) || (effort && !EFFORT.test(effort))) throw Error('Invalid model or effort')
  const result = await run(flow('session', '--host', host, '--repo', repo, '--prompt=' + prompt, '--context=' + context,
    ...(model ? ['--model=' + model] : []), ...(effort ? ['--effort=' + effort] : [])))
  const data = json(result.stdout)
  if (!result.exitCode && !result.isStdoutTruncated && data?.pending === true) {
    const { session, thread } = data
    if (host === 'claude' && /^[a-f0-9]{8}$/.test(session)) return { session }
    if (host === 'codex' && thread?.cwd && thread.name && ['cwd', 'prompt', 'name'].every(key => typeof thread[key] === 'string') &&
      (thread.model || '') === (model || '') && (thread.effort || '') === (effort || '')) return { thread }
  }
  throw Error(`Check py-flow ${model || effort ? '0.37' : '0.36'}+ and the CLI installation.`)
}
