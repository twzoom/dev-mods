export type Check = 'pass' | 'fail' | 'pending' | 'none'

export type Run = {
  id: number
  workflow: string
  title: string
  branch: string
  state: 'pass' | 'fail' | 'pending'
  createdAt: string
  status?: string
  startedAt?: string
  updatedAt?: string
  url: string
}

export type Pr = {
  updatedAt?: string
  head?: string
  number: number
  title: string
  author: string
  isDraft: boolean
  branch: string
  /** The branch it merges into, when the query asks for it. */
  base?: string
  url: string
  review: string
  checks: Check
  fork?: boolean
  failures?: string[]
  conflicts: boolean
  behind: boolean
  /** GitHub's mergeStateStatus, e.g. CLEAN, BLOCKED, UNKNOWN. */
  mergeState: string
  /** URLs of the issues this PR closes when merged. */
  closes: string[]
  labels: string[]
}

export type Issue = {
  coding?: { tier?: string; label?: string; planner?: boolean | null; plan?: string }
  updatedAt?: string
  number: number
  title: string
  url: string
  labels: string[]
  assignees: string[]
  milestone: string
  createdAt: string
  /** GitHub's issue status name, e.g. Backlog or In progress; empty when it has none. */
  status: string
}

export type Snapshot = {
  repo: string
  branch: string
  ahead: number
  behind: number
  dirty: number
  runs: Run[]
  prs: Pr[]
  /** The issues the pane lists: all open ones, or the search results. */
  issues: Issue[]
  /** Open issues regardless of the search, used to find the ones in work. */
  open: Issue[]
  /** Whether the repository has issue statuses. */
  hasStatuses: boolean
  /** Local and remote branch names. */
  branches: string[]
  fetchedAt: number
  cleanup?: string[]
  error: string
}

declare module 'claude-code' {
  interface PluginState {
    'gh-status': {
      snapshot: Shaped<Snapshot>
      collapsed: Shaped<string[]>
      recent: Shaped<string[]>
      note: Shaped<string>
      query: Shaped<string>
    }
  }
}
