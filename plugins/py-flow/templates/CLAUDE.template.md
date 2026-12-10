# CLAUDE.md

<One or two sentences: what this project is.>

## Workflow

One GitHub issue, worktree, PR and session per issue (`/clear` in between): `/py-flow:issue-work`, then
`/py-flow:pr-creation`. To plan ahead (in another session or with another model): `/py-flow:issue-plan` first. Fresh `py-flow:reviewer`s review plans and branches; plans and reviews live in
`.claude/plans/` (local only). Workflow rules: `.claude/workflow.md`; script settings: `.claude/workflow.toml`.

## Rules

- **Checks:** while coding run `py-check`; once per issue, before the push, the full suite (`pr-flow ship` / `test` or
  `py-check --full`). A hook ruff-fixes and formats each edit; prek (commit) runs ruff, pyrefly, unref and typos. Never
  `--no-verify`. New behavior gets tests, bug fixes regression tests.
- **uv only:** never pip or bare python, pytest, ruff, pyrefly or prek; a hook blocks any shell segment starting with
  one, even in quotes. Write a commit message to a file and use `git commit -F <file>`.

## Gotchas

- <What a newcomer would get wrong.>
