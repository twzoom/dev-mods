---
name: pr-creation
description: Push an issue's branch and open its pull request from the template beside this file, for CI to merge (merge:auto) or the owner to review, without waiting for CI. Use once the issue's code review has passed or was skipped as `issue-work` allows.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Read `../../PORTABILITY.md` relative to this file first for host equivalents.
Read `AGENTS.md` and run `pr-flow paths <n>` as described there before using any project paths.

First read `<rules>`, the project's own rules (skip it, or a section it lacks, when missing).

Run from the main checkout. Use the resolved worktree. `pr-flow` and `py-check` are this plugin's
commands, available via PATH or the bundled wrappers; `py-check -C <worktree>` checks the worktree.
`pr-flow` prints one line (`ship`: the local-tests line, a line naming the checks left to CI, then its result), or
one line naming the failed step. Run `ship`, `test` and `merge` in the background: they can take over 10 minutes. When the repository has issue statuses,
`pr-flow` sets them; without them, issues are only open or closed, and `pr-flow status` says so and succeeds. Never
set a status any other way. Start every new `py-flow:reviewer` using `workflow.md` "Reviewer" and the host model rules in `PORTABILITY.md`.

1. Fill in `${CLAUDE_SKILL_DIR}/pr.md` from the issue, the plan and the review files' statuses. Write it to a
   scratchpad file.
2. **Agent check**, `merge:auto` only, when due (below), before `ship`.
3. `pr-flow ship <n> --body <file> [--visible]`: on the clean worktree runs only the `[test] local_only` tests (the
   full suite with `no_ci`), pushes, opens the PR against `main` (or reuses the open one) with the issue's merge label
   and returns without waiting for CI. Before a `merge:auto` push it requires `origin/main` in the branch and, when
   due, the agent check: a pushed PR can merge by itself. For `merge:manual` it starts the review app. Outcomes:
   - `merges once CI passes`: done. Don't wait or poll: the merge workflow merges it and the next `sweep` cleans up.
   - `won't merge by itself`: the project has no merge workflow. Say so, and that `pr-flow upgrade` installs it;
     `pr-flow merge <n>` merges this one once CI passes.
   - `nothing new to push`: no new CI run starts. `pr-flow merge <n>` when CI has passed.
   - Merged (`no_ci` only): `ship` squash-merged and cleaned up (worktree, branches, `<plan>` and `<n>-*.md`).
   - `merge:manual`: the PR is open; with a review app it prints the review link `http://localhost:<port>`. The app
     keeps running until `cleanup` or `pr-flow stop <n>`.
   - Exit code 3: nothing was pushed, because the check is missing or stale at the head. Check, `checked`, `ship` again.
   - `remove that label`: the open PR is `merge:manual` and the issue is `merge:auto`. Ask the owner; never remove it
     yourself.
   - Behind `main` (`does not contain origin/main`): `git -C <worktree> merge origin/main` (never rebase), resolve
     conflicts, run `py-check -C <worktree>`, commit. Then `ship` again.
   - Local tests failed: read the file the line names, fix it, then `ship` again. A non-trivial fix gets a
     reviewer verify pass first.
   - `open, not merged: <why>` (`merge`, or `ship` with `no_ci`): GitHub's rules refused the merge (reviews, branch
     protection, merge queue); the issue is in review. Don't retry; report it.
   - A new head after any of these needs a new check, when one is due.

   **Resuming** an open PR (`sweep` reported it, or the owner asks): for a red run, inspect the linked logs
   (`gh run view <run-id> --log-failed` for Actions), fix the cause, run `py-check -C <worktree>`, commit and `ship`
   (stacked PRs repeat `test` and `open`). Behind `main`: merge it as above and `ship`. Green and unchanged:
   `pr-flow merge <n>`. Never call a PR with unverified CI ready.
4. Report the PR link, whether it merged or waits for CI and, for a manual PR, the review link as plain `http://localhost:<port>`. If
   the agent check was due: the screenshots or output files compared, the mockup boards (or the issue's described
   behavior), the head and result, or "no visible effect". If it was relabeled: why.

## Agent check

Only with a `[visible]` section in `<config>`: without one no check is ever due, and `--visible` is not
passed. Due when the branch changes anything under its `paths` (`ship` checks these itself), or when the issue's
purpose is a visible change, whatever the paths: then pass `--visible` to `ship`. It is sticky for the worktree: every
later head needs the check too. The project's own steps (test data, other output to compare, setup) are in
`workflow.md` "Agent check".

Every due check ends in `pr-flow checked <n> --note <text> --head <sha>`, also when nothing shows (`--note "no visible
effect"`, no screenshots needed). The sha is the one `check` printed, or the worktree HEAD the output was produced at.
The record counts only for that head: after any later commit, check again.

A new or redesigned view without an approved mockup: relabel. Otherwise compare with
`<mockup>` (a small visible fix without a mockup: with the behavior the issue describes).

- App: write a step file to the scratchpad that fills the app with test data and screenshots the changed screens.
  Run `pr-flow check <n> --steps <file> --out <scratchpad dir>` (it starts the app, runs the steps and stops the app),
  then Read the screenshots and compare. A step-file mistake (wrong target, missing navigation) is fixed and re-run,
  not a reason to relabel.
- Difference: fix it, check again, `checked` and `ship`. One fix round (other re-runs don't count).
- Relabel when the check can't be done (a tool it needs is not installed: report the install command, don't download
  it yourself; or the changed state can't be reached even after filling the app with data, e.g. an upload the tool
  can't do), or a difference remains or can't be fixed without an owner decision: `pr-flow relabel <n>`,
  then `ship` (it starts the review app) and report why.

## Manual PRs

Owner comments: fix them, a reviewer verifies non-trivial fixes once, then `ship` again (re-pushes, restarts the review
app) and give the new link. After the owner merges: `pr-flow cleanup <n>` (or the next session's `sweep`); both stop
the app first. Closed unmerged or app no longer wanted: `pr-flow stop <n>`, `pr-flow status <n> backlog`, and ask
before deleting anything.
`cleanup` skips (and says why) when the PR isn't merged, the worktree is dirty or the branch has unpushed commits.
Before deleting, it kills the processes run from the worktree and test-renames the folder; if something else holds it
(a shell or session sitting there, an editor, an open file), it fails with nothing deleted and names likely holders.
Usually that is this session after the filetree plugin's "Follow work" ran `/cd` into it: ask the owner to `/cd` back
to the main checkout (and suggest "Follow work" off in `/config` under filetree), then re-run `cleanup`. A half-removed
folder (no `.git`) is deleted by `cleanup` or `sweep` if nothing in it differs from the branch; otherwise it lists the
files: show the owner and ask before deleting any.

## Stacked PR

The branch builds on an unmerged PR: always `merge:manual`. `workflow.md` "Stacked PR" says what this means here.
Set it up with `pr-flow start <n> <slug> --base <parent branch>`. After `pr-flow test <n>`, open it with
`pr-flow open <n> --body <file> --base <parent branch>` (`ship` opens against `main`). Then, with a review app,
`pr-flow review <n>` for the review link.

Never push to `main`, never force-push, never merge except through `pr-flow ship` or `merge`. PRs follow `workflow.md`
"Privacy"; never secrets or personal data. If `gh` is missing or not logged in, stop and report it (`winget install
--id GitHub.cli` or `brew install gh`, then `! gh auth login`).
