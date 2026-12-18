---
name: issue-plan
description: Plan one GitHub issue ahead and get the plan approved, without starting the work, so another session (or model) can code it with issue-work. Use only when the owner says to plan an issue ahead or without starting it.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Read `../../PORTABILITY.md` relative to this file only when the host isn't Claude Code or a command is missing.
Read `AGENTS.md`, then run `pr-flow paths <n>`: angle-bracket paths are the values it prints. Stop on a conflict it
reports and never create a second plan or worktree. Then read `<rules>`, the project's own rules (skip it, or a
section it lacks, when missing).

One session plans one issue; a later session codes it with `/py-flow:issue-work <n>`, which starts from the approved
plan. Run every command from the main checkout. For a read-only smoke test, only read the issue with
`pr-flow issue <n>`, inspect the relevant files and return a draft in chat using the plan template. Skip sweep, all
writes, publishing, status changes and approval. Stop there. Otherwise, session start: `pr-flow sweep` and report it.
When a cleanup fails, read `${CLAUDE_SKILL_DIR}/../pr-creation/manual.md`; ask the owner before deleting any file.

## Steps

1. **Plan.** Read `pr-flow coding <n> --host <host>` with the active host (`claude` or `codex`).
   Reassess changed requirements per `../issue-creation/tiers.md` relative to this file.
   Read `${CLAUDE_SKILL_DIR}/../issue-work/SKILL.md` and follow its steps 1 (Issue) and 2 (Plan), with one
   change: there is always a `<plan>`. Where step 2 plans in the session: write it yourself from
   `${CLAUDE_SKILL_DIR}/../issue-work/plan.md`; otherwise the planner does. Its first line stays `Status: draft`.
2. **Approval.** Show the plan's path and a short summary, and ask the owner to approve it or say what to change.
   Changes: edit the plan and ask again.
3. **Mark it approved.** `git fetch origin`, then `git rev-parse --short origin/main`, and replace the first line with
   `Status: approved at <sha>`. Tell the owner to start a new conversation and run `/py-flow:issue-work <n>`, naming
   the first model and effort from a fresh `pr-flow coding <n> --host <host>` when ready.
   Otherwise ask them to choose once through Work or Resume or resolve the tier on GitHub.

## Rules

- Never create a worktree or branch, write code or commit: the work starts in `/py-flow:issue-work`.
- Planning sets no status. When the repository has issue statuses, `pr-flow` sets them once the work starts; without
  statuses, issues are only open or closed, and `pr-flow status` says so and succeeds. Never set a status any other
  way. Planning dropped: `pr-flow status <n> backlog`.
- Start each subagent with the model and effort `pr-flow model <role>` prints; a model named for that role in
  `CLAUDE.md`, or in `workflow.md` "Reviewer", wins. Omit a null value, and the effort when the subagent tool takes
  none.
- The plan is the owner's once approved: a later change needs their approval again.
