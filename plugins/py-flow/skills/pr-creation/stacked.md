# Stacked PR

The branch builds on an unmerged PR: always `merge:manual`, because the merge workflow skips PRs targeting another
PR's branch. `workflow.md` "Stacked PR" says what this means here.

- Set it up with `pr-flow start <n> <slug> --base <parent branch>`.
- After `pr-flow test <n>`, open it with `pr-flow open <n> --body <file> --base <parent branch>` (`ship` opens against
  `main`). Then, with a review app, `pr-flow review <n>` for the review link.
- Resuming after a red run: fix, commit, then `test` and `open` again instead of `ship`.
