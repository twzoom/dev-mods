---
name: issue-work
description: Work one GitHub issue from its owner decisions (or a plan approved with issue-plan) to a merged or open PR in this session, with planner and reviewer subagents. Use when the owner says to start, do or resume an issue.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Read `../../PORTABILITY.md` relative to this file only when the host isn't Claude Code or a command is missing.
Read `AGENTS.md`, then run `pr-flow paths <n>`: angle-bracket paths are the values it prints. Stop on a conflict it
reports and never create a second plan or worktree. Then read `<rules>`, the project's own rules (skip it, or a
section it lacks, when missing).

One session per issue: plan (unless `/py-flow:issue-plan` approved a plan ahead), code, fix review findings and ship
it here; start a new conversation after it is merged or open for review. Run every command from the main checkout and
never `cd` into the worktree (Windows then can't delete it): use `git -C <wt>`, `uv --directory <wt>`, and absolute
paths under `<wt>` for reading and editing. `<wt>` is `<worktree>`. `py-check -C <wt>` checks it.
At session start, run `pr-flow sweep` and report the results: merged issues cleaned up and CI results of PRs. When a
cleanup fails, read `../pr-creation/manual.md`, relative to this file; ask the owner before deleting any file.

## Steps

0. **Plan.** A worktree that exists (resuming): read the issue (`pr-flow issue <n>`) and `<plan>` when it
   exists, then go to step 3. Else, when `<plan>` starts
   with `Status: approved at <sha>`, the owner approved it ahead: read it and the issue, skip steps 1 and 2 and check
   that it still fits. `git fetch origin`, then `git diff --stat <sha> origin/main -- <the files the plan names>`, and
   check that the existing files it changes are still there. A named file changed or gone: read the change; when the
   plan no longer fits, ask the owner (update the plan and approve it again, go ahead as written, or stop). Never
   change an approved plan silently. A plan starting with `Status: draft`: ask the owner to approve it now (then mark
   it as `/py-flow:issue-plan` does, read the issue and go to step 3) or to finish the planning (steps 1 and 2). No
   plan: steps 1 and 2.
1. **Issue.** `pr-flow issue <n>` prints the issue as JSON, without the comments of people outside the
   repository (`hidden_comments` counts them: tell the owner). New work: `/py-flow:issue-creation` first. At most one
   merge label (none: `default_merge` of `<config>`).
   **Split** it only when it is likely to pass about 1,000 changed lines outside tests, prose docs and data files and
   its parts can each ship on their own: the issue keeps the first part, the others become new issues with the same
   labels, a comment on the original lists them, and you work the first. Read no other open issues. An approved plan
   is never split.
2. **Plan.** A one-commit issue: plan in this session. More than one commit, or a change to stored data or a public
   API: a fresh `py-flow:planner` with the issue number writes `<plan>`. Where none can run, write `<plan>` yourself
   from `plan.md` beside this file and say so.
   **Decide.** Ask the owner only about public APIs, stored data, product direction and anything hard to undo, the
   planner's questions included, all in one round (recommended option first, each question self-contained). Post the
   answers as one issue comment headed "Owner decisions", and send them to the planner as a follow-up. Settle every
   other choice yourself with your recommended option, and list those in one comment headed "Decisions made".
   **Plan review** only when `workflow.md` "Plan review" calls for it (without that section: a migration or anything
   that deletes data): a fresh `py-flow:reviewer` checks `<plan>` and writes `<plan_review>`. Fix BLOCKING and MINOR
   findings in the plan, with no verify pass.
   **Mockups** only for a new screen or a redesign of an existing one: draw them (`<mockup>`) and get them approved
   before any UI or template code. Other visible changes follow the issue's description.
3. **Worktree.** `pr-flow start <n> <slug>` (slug: a few lowercase words of the title, joined by `-`). It creates
   `<wt>` on `issue/<n>-<slug>` from `origin/main` and sets it up (`[worktree]` of `<config>`, then `uv sync`;
   `workflow.md` "Worktree"). If the issue builds on an unmerged PR, ask the owner first and read
   `../pr-creation/stacked.md`, relative to this file. A worktree that exists: continue from its commits.
4. **Code.** Follow `AGENTS.md`'s mandatory steps and the subsystem `AGENTS.md`s. Test while coding with
   `py-check -C <wt>` (foreground, `timeout` 600000). Commit in logical steps (message in
   a scratchpad file, `git -C <wt> commit -F <file>`, the attribution trailer); never `--no-verify`,
   never push by hand. A step of an approved plan that doesn't fit the code: ask the owner, don't change the plan
   silently.
5. **Code review**, unless `workflow.md` "Code review" lets this change skip it. Without that section, skip it only
   when all of these hold, judged from `git -C <wt> diff --stat origin/main...HEAD` and the diff: at most 100 changed
   lines outside tests and prose docs; a behavior change has a test; no change to public APIs, stored data, security
   or privacy, dependencies, CI, or the instructions agents follow (skills, agents, hooks, `AGENTS.md`, `CLAUDE.md`); and
   `py-check -C <wt>` passes. When unsure, or the owner asks for it: review. Skipped: say so and why in the PR.
   The review: a fresh `py-flow:reviewer` with the issue number, `<wt>`, the plan path (if any) and the base
   `origin/main`; it writes `<review>`. One pass: fix BLOCKING and MINOR findings (NITs optional) in one commit, with
   no verify pass. A finding you disagree with: ask the owner with both sides.
6. **Ship.** Follow `/py-flow:pr-creation`. Don't wait for CI: the session ends after `ship`. A red run is reported
   by the next `sweep`, and work resumes on that issue.

## Rules

- The issue's state follows the work. When the repository has issue statuses, `pr-flow` sets them: `start` sets In
  progress, opening a `merge:manual` PR sets In review, closing it through the merge sets Done. Without statuses,
  issues are only open or closed, and `pr-flow status` says so and succeeds. Never set a status any other way.
  Work dropped or paused: `pr-flow status <n> backlog`.
- Start each subagent with the model and effort `pr-flow model <role>` prints (`plan`, `review`, `research`); a model
  named for that role in `CLAUDE.md`, or in `workflow.md` "Reviewer", wins. Omit a null value, and the effort when the
  subagent tool takes none.
- Give a subagent paths and the issue number, never pasted content. A new review starts a fresh reviewer.
- Keep the context small: batch independent reads, read files and the spec (`workflow.md` "Spec") by section, run
  tests with `-q --tb=short`, save long output to a scratchpad file. Keep working in this session.
- Manual steps (captures, the owner's UI checks): exact step-by-step instructions.
- Issues and PRs: follow `workflow.md` "Privacy"; never secrets or personal data. Never push to `main`,
  never force-push, merge only through `pr-flow ship` or `merge`, only for `merge:auto`.
- `gh --jq` filters with inner double quotes break in PowerShell: use Bash or parse JSON with ConvertFrom-Json.
- Work outside an issue goes on a branch, except a small change the owner asks to commit on `main` (no push).
