export type Check = 'pass' | 'fail' | 'pending' | 'none'

export type Run = {
  id: number
  workflow: string
  title: string
  branch: string
  state: 'pass' | 'fail' | 'pending'
  createdAt: string
  url: string
}

export type Pr = {
  number: number
  title: string
  author: string
  isDraft: boolean
  branch: string
  url: string
  review: string
  checks: Check
  conflicts: boolean
  behind: boolean
  /** GitHub's mergeStateStatus, e.g. CLEAN, BLOCKED, UNKNOWN. */
  mergeState: string
  /** URLs of the issues this PR closes when merged. */
  closes: string[]
  labels: string[]
}

export type Issue = {
  number: number
  title: string
  url: string
  labels: string[]
  assignees: string[]
  milestone: string
  createdAt: string
}

export type Snapshot = {
  repo: string
  branch: string
  ahead: number
  behind: number
  dirty: number
  runs: Run[]
  prs: Pr[]
  /** The issues listed in the pane: the latest ones, or the search results. */
  issues: Issue[]
  /** Open issues regardless of the search, used to find the ones in work. */
  open: Issue[]
  /** Local and remote branch names. */
  branches: string[]
  fetchedAt: number
  error: string
}

declare module 'claude-code' {
  interface PluginState {
    'gh-status': {
      snapshot: Shaped<Snapshot>
      collapsed: Shaped<string[]>
      note: Shaped<string>
      query: Shaped<string>
      started: Shaped<number[]>
    }
  }
}
