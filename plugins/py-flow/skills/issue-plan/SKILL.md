---
name: issue-plan
description: Plan one GitHub issue ahead and get the plan approved, without starting the work, so another session (or model) can code it with issue-work. Use only when the owner says to plan an issue ahead or without starting it.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Read `../../PORTABILITY.md` relative to this file first for host equivalents.
Read `AGENTS.md` and run `pr-flow paths <n>` as described there before using any project paths.

First read `<rules>`, the project's own rules (skip it, or a section it lacks, when missing).

One session plans one issue; a later session codes it with `/py-flow:issue-work <n>`, which starts from the approved
plan. Run every command from the main checkout. `pr-flow` and `py-check` are this plugin's commands, available via PATH or the bundled wrappers. For a read-only smoke test, only read the issue with `pr-flow issue <n>`, inspect the relevant files and
return a draft in chat using the plan template. Skip sweep, all writes, publishing, status changes and approval.
Stop there. Otherwise, session start: `pr-flow sweep` and report it.

## Steps

1. **Plan.** Read `${CLAUDE_SKILL_DIR}/../issue-work/SKILL.md` and follow its steps 1 (Issue) and 2 (Plan review),
   with one change: always write `<plan>` from `${CLAUDE_SKILL_DIR}/../issue-work/plan.md`, and have
   it reviewed only when step 2 says so. The plan's first line stays `Status: draft`.
2. **Approval.** Show the plan's path and a short summary, and ask the owner to approve it (AskUserQuestion: approve,
   or what to change). Changes: edit the plan and ask again.
3. **Mark it approved.** `git fetch origin`, then `git rev-parse --short origin/main`, and replace the first line with
   `Status: approved at <sha>`. Tell the owner to `/clear` and run `/py-flow:issue-work <n>`, with any model.

## Rules

- Never create a worktree or branch, write code or commit: the work starts in `/py-flow:issue-work`.
- Planning sets no status. When the repository has issue statuses, `pr-flow` sets them once the work starts; without
  statuses, issues are only open or closed, and `pr-flow status` says so and succeeds. Never set a status any other
  way. Planning dropped: `pr-flow status <n> backlog`.
- Start every new `py-flow:reviewer` using `workflow.md` "Reviewer" and the host model rules in `PORTABILITY.md`.
- The plan is the owner's once approved: a later change needs their approval again.
