---
name: pr-creation
description: Push an issue's branch and open its pull request from the template beside this file, for CI to merge (merge:auto) or the owner to review, without waiting for CI. Use once the issue's code review has passed or was skipped as `issue-work` allows.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Read `../../PORTABILITY.md` relative to this file only when the host isn't Claude Code or a command is missing.
Read `AGENTS.md` unless it is already in your context, then run `pr-flow paths <n>`: angle-bracket paths are the
values it prints. Stop on a conflict; never create a second plan or worktree. Then read `<rules>`, the project's own
rules (skip what is missing).

Run from the main checkout. `pr-flow` prints its result, or one line naming the failed step. Run `ship`, `test` and
`merge` in the background: they can take over 10 minutes. When the repository has issue statuses, `pr-flow` sets them;
without them, issues are only open or closed, and `pr-flow status` says so. Never set a status any other way.

Read only when it applies:
- `<config>` has a `[visible]` section: `${CLAUDE_SKILL_DIR}/agent-check.md`, before step 2.
- The branch builds on an unmerged PR: `${CLAUDE_SKILL_DIR}/stacked.md`, before step 2.
- Owner comments on a manual PR, cleanup after the owner merges, a folder that can't be removed:
  `${CLAUDE_SKILL_DIR}/manual.md`.

1. Only when the owner asks for mockups, manual PRs included: read `pr-flow issue <n>`, verify owner approval
   of the latest Mockups comment per `../issue-work/mockups.md`, hold shipping until approved, and link the preview
   and approval in the PR. Always fill in `${CLAUDE_SKILL_DIR}/pr.md` in a scratchpad file,
   from the issue, the plan and the review files' statuses.
2. `pr-flow ship <n> --body <file> [--visible]` runs the `[test] local_only` tests (all with `no_ci`), pushes and
   opens the PR with the issue's merge label, without waiting for CI. Every push needs `origin/main` in the branch, so
   the second of two PRs takes the first one in. A `merge:auto` push also needs any due agent check: the PR can merge
   by itself. For `merge:manual` it starts the review app. Outcomes:
   - `merges once CI passes`: done. The merge workflow merges it and the next `sweep` cleans up.
   - `won't merge by itself`: no merge workflow (`pr-flow upgrade` installs it). Say so; `pr-flow merge <n>` once CI
     passes.
   - `nothing new to push`: no new CI run. `pr-flow merge <n>` when CI has passed.
   - Merged (`no_ci`): merged and cleaned up.
   - `merge:manual`: the PR is open, with a review link if there is an app (`pr-flow stop <n>` stops it).
   - Exit code 3: nothing pushed, the agent check is missing or stale at the head.
   - `remove that label`: the PR is `merge:manual`, the issue `merge:auto`. Ask the owner; never remove it yourself.
   - `does not contain origin/main`: `git -C <worktree> merge origin/main` (never rebase), resolve as below,
     run `py-check -C <worktree>`, commit, `ship` again.
   - Local tests failed: read the file the line names, fix, `ship` again.
   - `open, not merged: <why>`: GitHub's rules refused the merge. Don't retry; report it.

   **Conflicts** are yours to resolve, not the owner's. For each file read what the other side changed and why
   (`git -C <worktree> log -p HEAD..origin/main -- <file>`, then `pr-flow issue <n>` for the issue its commit names), and
   keep both changes working, their tests included. Never drop the other side's change to end a conflict. Ask the owner
   only when the two issues contradict each other.

   **Resuming** an open PR: for a red run read its logs (`gh run view <run-id> --log-failed`), fix, run `py-check`,
   commit, `ship`. Behind `main`: merge it as above and `ship`, conflicts included. Green and unchanged:
   `pr-flow merge <n>`. Never call a PR with unverified CI ready.
3. Report the PR link, whether it merged or waits for CI, any review link and any agent check.

Never push to `main`, never force-push, never merge except through `pr-flow ship` or `merge`. PRs follow `workflow.md`
"Privacy"; never secrets or personal data. If `gh` is missing or not logged in, stop and report it (`winget install
--id GitHub.cli` or `brew install gh`, then `! gh auth login`).
