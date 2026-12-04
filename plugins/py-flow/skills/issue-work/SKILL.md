---
name: issue-work
description: Work one GitHub issue from its owner decisions to a merged or open PR in this session, with reviewer subagents for the plan and the code. Use when the owner says to start, do or resume an issue.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

First read `.claude/workflow.md`, the project's own rules (skip it, or a section it lacks, when missing).

One session per issue: plan, code, fix review findings and ship it here; `/clear` after it is merged or open for
review. Run every command from the main checkout (the repo root) and never `cd` into the
worktree (Windows then can't delete it): use `git -C <wt>`, `uv --directory <wt>`, and absolute paths under `<wt>`
for Read, Edit and Write. `<wt>` is `.claude/worktrees/<n>`. `pr-flow` and
`py-check` are this plugin's commands, on the Bash tool's `PATH`; `py-check -C <wt>` checks the worktree.
Session start: `pr-flow sweep` (cleans up merged issues, reports the CI of PRs merged since the last sweep) and report
it.

## Steps

1. **Issue.** `gh issue view <n> --json title,body,labels,state,comments` (`--comments` alone drops the
   body). New work: `/py-flow:issue-creation` first. At most one merge label (none: `default_merge` of
   `.claude/workflow.toml`).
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
   never push by hand.
5. **Code review.** A fresh `py-flow:reviewer` with the issue number, `<wt>`, the plan path (if any) and the base
   `origin/main`; it writes `.claude/plans/<n>-review.md`. Fix BLOCKING and MINOR findings (NITs optional) in one
   commit. Only after a BLOCKING finding: SendMessage the same reviewer to verify the fix commit once. Still
   BLOCKING, or a finding you disagree with: ask the owner with both sides.
6. **Ship.** `/py-flow:pr-creation`.

## Rules

- The issue's state follows the work. When the repository has issue statuses, `pr-flow` sets them: `start` sets In
  progress, opening a `merge:manual` PR sets In review, closing it through the merge sets Done. Without statuses,
  issues are only open or closed, and `pr-flow status` says so and succeeds. Never set a status any other way.
  Work dropped or paused: `pr-flow status <n> backlog`.
- Product and rules questions go to the owner; small wording and test choices you may decide, and say so.
- Give the reviewer paths and the issue number, never pasted content. One reviewer per review; it starts fresh (cheaper
  than resuming one with an old context).
- Keep the context small: batch independent reads, read files and the spec by section, run tests with
  `-q --tb=short`, save long output to a scratchpad file. If the context grows long mid-issue, write a short
  `.claude/plans/<n>-handoff.md` (done, next, open points) and tell the owner to `/clear`.
- Manual steps (captures, the owner's UI checks): exact step-by-step instructions.
- Issues and PRs: follow `workflow.md` "Privacy"; never secrets or personal data. Never push to `main`,
  never force-push, merge only through `pr-flow ship` or `merge`, only for `merge:auto`.
- `gh --jq` filters with inner double quotes break in PowerShell: use the Bash tool for those.
- Work outside an issue goes on a branch, except a small change the owner asks to commit on `main` (no push).
