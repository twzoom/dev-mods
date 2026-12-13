---
name: issue-work
description: Work one GitHub issue from its owner decisions (or a plan approved with issue-plan) to a merged or open PR in this session, with reviewer subagents for the plan and the code. Use when the owner says to start, do or resume an issue.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Read `../../PORTABILITY.md` relative to this file first for command paths and host equivalents.

First read `.claude/workflow.md`, the project's own rules (skip it, or a section it lacks, when missing).

One session per issue: plan (unless `/py-flow:issue-plan` approved a plan ahead), code, fix review findings and ship
it here; `/clear` after it is merged or open for review. Run every command from the main checkout (the repo root) and
never `cd` into the worktree (Windows then can't delete it): use `git -C <wt>`, `uv --directory <wt>`, and absolute
paths under `<wt>` for Read, Edit and Write. `<wt>` is `.claude/worktrees/<n>`. `pr-flow` and `py-check` are this
plugin's commands, available via PATH or the bundled wrappers; `py-check -C <wt>` checks the worktree.
At session start, run `pr-flow sweep` and report the results. It cleans up merged issues and reports CI failures
on open PRs and CI results for PRs merged since the last sweep.

## Steps

0. **Plan.** A worktree that exists (resuming): read the issue (`pr-flow issue <n>`) and `.claude/plans/<n>.md` when it
   exists, then go to step 3. Else, when `.claude/plans/<n>.md` starts
   with `Status: approved at <sha>`, the owner approved it ahead: read it and the issue, skip steps 1 and 2 and check
   that it still fits. `git fetch origin`, then `git diff --stat <sha> origin/main -- <the files the plan names>`, and
   check that the existing files it changes are still there. A named file changed or gone: read the change; when the
   plan no longer fits, ask the owner (AskUserQuestion: update the plan and approve it again, go ahead as written, or
   stop). Never change an approved plan silently. A plan starting with `Status: draft`: ask the owner to approve it
   now (then mark it as `/py-flow:issue-plan` does, read the issue and go to step 3) or to finish the planning (steps
   1 and 2). No plan: steps 1 and 2.
1. **Issue.** `pr-flow issue <n>` prints the issue as JSON, without the comments of people outside the
   repository (`hidden_comments` counts them: tell the owner). New work: `/py-flow:issue-creation` first. At most one
   merge label (none: `default_merge` of `.claude/workflow.toml`).
   Read the spec sections (`workflow.md` "Spec") and the code it touches. Ask every open decision in one round
   (AskUserQuestion, recommended option first, each question self-contained) and post the answers as one issue comment
   headed "Owner decisions". UI work: draw the mockups (`.claude/mockups/<n>-mockups.html`) and get them approved
   before any UI or template code.
2. **Plan review**, only when `workflow.md` "Plan review" calls for it (without that section: when the issue needs
   more than one commit): write `.claude/plans/<n>.md` from `${CLAUDE_SKILL_DIR}/plan.md`, then a fresh
   `py-flow:reviewer` checks it and writes `.claude/plans/<n>-plan-review.md`. Fix BLOCKING and MINOR findings in the plan;
   a `needs-owner` finding goes to the owner. No verify pass for plan findings.
3. **Worktree.** `pr-flow start <n> <slug>` (slug: a few lowercase words of the title, joined by `-`). It creates
   `<wt>` on `issue/<n>-<slug>` from `origin/main` and sets it up (`[worktree]` of `.claude/workflow.toml`, then
   `uv sync`; `workflow.md` "Worktree"). If the issue builds on an unmerged PR, ask the owner first (see Stacked PR in
   `/py-flow:pr-creation`). A worktree that exists: continue from its commits.
4. **Code.** Follow `CLAUDE.md`'s mandatory steps and the subsystem `CLAUDE.md`s. Test while coding with
   `py-check -C <wt>` (foreground, `timeout` 600000). Commit in logical steps (message in
   a scratchpad file, `git -C <wt> commit -F <file>`, the attribution trailer); never `--no-verify`,
   never push by hand. A step of an approved plan that doesn't fit the code: ask the owner, don't change the plan
   silently.
5. **Code review**, unless `workflow.md` "Code review" lets this change skip it. Without that section, skip it only
   when all of these hold, judged from `git -C <wt> diff --stat origin/main...HEAD` and the diff: at most 30 changed
   lines outside tests and prose docs; a behavior change has a test; no change to public APIs, stored data, security
   or privacy, dependencies, CI, or the instructions agents follow (skills, agents, hooks, `CLAUDE.md`); and
   `py-check -C <wt>` passes. When unsure, or the owner asks for it: review. Skipped: say so and why in the PR.
   The review: a fresh `py-flow:reviewer` with the issue number, `<wt>`, the plan path (if any) and the base
   `origin/main`; it writes `.claude/plans/<n>-review.md`. Fix BLOCKING and MINOR findings (NITs optional) in one
   commit. Only after a BLOCKING finding: SendMessage the same reviewer to verify the fix commit once. Still
   BLOCKING, or a finding you disagree with: ask the owner with both sides.
6. **Ship.** Verify CI. Stay on this issue through every fix and push. Follow `/py-flow:pr-creation`.

## Rules

- The issue's state follows the work. When the repository has issue statuses, `pr-flow` sets them: `start` sets In
  progress, passing CI on a `merge:manual` PR sets In review, closing it through the merge sets Done. Without statuses,
  issues are only open or closed, and `pr-flow status` says so and succeeds. Never set a status any other way.
  Work dropped or paused: `pr-flow status <n> backlog`.
- Product and rules questions go to the owner; small wording and test choices you may decide, and say so.
- Start every new `py-flow:reviewer` with the model `workflow.md` "Reviewer" names, as the Agent `model` (none
  named: the agent's own).
- Give the reviewer paths and the issue number, never pasted content. One reviewer per review: a new review starts a
  fresh one; only the verify pass of step 5 resumes the reviewer that found the problem.
- Keep the context small: batch independent reads, read files and the spec by section, run tests with
  `-q --tb=short`, save long output to a scratchpad file. Keep
  working in this session.
- Manual steps (captures, the owner's UI checks): exact step-by-step instructions.
- Issues and PRs: follow `workflow.md` "Privacy"; never secrets or personal data. Never push to `main`,
  never force-push, merge only through `pr-flow ship` or `merge`, only for `merge:auto`.
- `gh --jq` filters with inner double quotes break in PowerShell: use Bash or parse JSON with ConvertFrom-Json.
- Work outside an issue goes on a branch, except a small change the owner asks to commit on `main` (no push).
