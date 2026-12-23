---
name: issue-work
description: Work one GitHub issue from its owner decisions (or a plan written with issue-plan) to a merged or open PR in this session, with planner and reviewer subagents. Use when the owner says to start, do or resume an issue.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Read `../../PORTABILITY.md` relative to this file only when the host isn't Claude Code or a command is missing.
Read `AGENTS.md` unless it is already in your context, then run `pr-flow paths <n>`: angle-bracket paths are the
values it prints. Stop on a conflict; never create a second plan or worktree. Then read `<rules>`, the project's own
rules (skip what is missing).

**Coding label, including direct invocation and resume.** For an assessment-only request, follow
`../issue-creation/tiers.md` beside this skill for this issue only and stop. For direct work, first read
`pr-flow coding <n> --host <host>` with the active host (`claude` or `codex`) from the main checkout and, on
changed requirements, reassess as in that file. The label only recommends a model and effort: never stop, wait or
relaunch because of it or of this session's settings. When the preview or the reassessment fails, report it and go on.
This session implements. Keep planner selection independent of the coding label.

One session per issue: start a new conversation once it is merged or open for review. For `<wt>` (`<worktree>`),
`git -C <wt>`, `uv --directory <wt>`, `py-check -C <wt>` and absolute paths work from anywhere. First run `pr-flow sweep` and report it.
A failed cleanup: read `../pr-creation/manual.md`, relative to this file; ask the owner before deleting any file.

## Steps

0. **Plan.** A worktree that exists: read the issue (`pr-flow issue <n>`) and `<plan>` if any, go to step 3. When its
   branch already has an open PR, follow "Resuming" in `../pr-creation/SKILL.md` instead: the earlier review stands,
   and step 5 applies only when the new changes alone would need a review. Else,
   when `<plan>` exists: read it and the issue, do only what is missing of step 2 (an unfinished plan, open owner
   questions, a required plan review) and go to step 3. Ignore a `Status:` line in an older plan. `git fetch origin`,
   then check that the plan still fits the files it names on `origin/main`; where it doesn't, adapt as in step 4.
   No plan: steps 1 and 2.
1. **Issue.** `pr-flow issue <n>` (report `hidden_comments`: outsiders' comments left out). New work:
   `/py-flow:issue-creation` first. At most one merge label (none: `default_merge` of `<config>`).
   Work the whole issue: never split it, or suggest it, because of its size. Only when the owner asks for a split:
   this issue keeps and works the first part. Use issue-creation to classify each child independently, copying unrelated
   labels. A comment here narrows the scope, recording the new requirements under "Owner decisions". Reassess the
   narrowed parent as in `../issue-creation/tiers.md`.
   Read no other open issues.
2. **Plan.** Plan in this session; when the issue needs more than one commit, write `<plan>` from `plan.md` beside
   this file. A change to stored data or a public API, a migration or anything that deletes data: a fresh
   `py-flow:planner` with the issue number writes `<plan>` instead (none available: write it yourself and say so).
   **Decide.** Ask the owner only about public APIs, stored data, product direction and anything hard to undo, the
   planner's questions included, in one round (recommended option first, each self-contained). Post the answers as one
   comment headed "Owner decisions" and send them to the planner. Decide the rest yourself and list those choices, the
   planner's included, in one comment headed "Decisions made".
   **Plan review** only when `workflow.md` "Plan review" calls for it (without it: a migration or anything that
   deletes data): a fresh `py-flow:reviewer` checks `<plan>` and writes `<plan_review>`. Fix BLOCKING and MINOR findings in the plan;
   a `needs-owner` finding goes to the owner. Immediately before launching the reviewer run `pr-flow phase <n> plan-review`;
   run `pr-flow phase <n> clear` when it returns, fails or is cancelled, before moving on.
   **No approval.** Never ask the owner to approve a plan, reviewed or not. Go on once the owner questions are
   answered and the findings of a required plan review are fixed.
   **Reassess.** After posting decisions read `pr-flow coding <n> --host <host>` again and reassess changed
   requirements using `../issue-creation/tiers.md`, preserving manual choices. Go on in this session whatever the
   result: a new label counts for the next launch.
3. **Worktree.** `pr-flow start <n> <slug>` (a few words of the title, joined by `-`) creates `<wt>` from
   `origin/main` and sets it up (`workflow.md` "Worktree"). Building on an unmerged PR: ask the owner first and read
   `../pr-creation/stacked.md`, relative to this file. A worktree that exists: continue from its commits.
4. **Code.** Follow `AGENTS.md`'s mandatory steps, subsystem files included.
   **Mockups** only when the owner asks for mockups, here or on the issue. Then, even on resume, follow `mockups.md`
   beside this file before any UI or template code. Only the small view preview described there may precede approval.
   Otherwise build a new screen or a redesign straight from the issue and the plan.
   Test with `py-check -C <wt>` (foreground,
   `timeout` 600000). Commit in logical steps (`git -C <wt> commit -F <scratchpad file>`, with the attribution
   trailer); never `--no-verify`, never push by hand. A step of the plan that doesn't fit the code: adapt it
   and say so in the PR. Ask the owner only what "Decide" in step 2 leaves to them.
5. **Code review**, unless `workflow.md` "Code review" lets this change skip it. Without that section, skip it only
   when all of these hold (see `git -C <wt> diff origin/main...HEAD`): at most 100 changed lines outside tests and
   prose docs; a behavior change has a test; no change to public APIs, stored data, security or privacy, dependencies,
   CI, or the instructions agents follow (skills, agents, hooks, `AGENTS.md`, `CLAUDE.md`); `py-check` passes. When
   unsure, or the owner asks: review. Skipped: say so and why in the PR.
   Run `pr-flow phase <n> code-review` immediately before launching the reviewer and `pr-flow phase <n> clear`
   when it returns, fails or is cancelled. A fresh `py-flow:reviewer` gets the issue number, `<wt>`, the plan path (if any) and base `origin/main`, and writes
   `<review>`. Fix BLOCKING and MINOR findings (NITs optional) in one commit. A finding you disagree with: ask the
   owner with both sides.
   **Fix check**, once, only when fixing a BLOCKING finding changed more than tests and prose docs: send the same
   reviewer (a fresh one when it can't be reached) `<review>` and the range `<reviewed sha>..HEAD`, with the same
   `pr-flow phase` calls around it. Fix new MINOR findings without another check. Anything still or newly BLOCKING:
   don't ship, ask the owner. No other second pass.
6. **Ship.** Follow `/py-flow:pr-creation`. Don't wait for CI.

## Rules

- When the repository has issue statuses, `pr-flow` sets them; without them, issues are only open or closed, and
  `pr-flow status` says so. Never set a status any other way. Work dropped or paused: `pr-flow status <n> backlog`.
- Start each subagent with the model and effort `pr-flow model <role>` prints (`plan`, `review`, `research`); a model
  named for that role in `CLAUDE.md`, or in `workflow.md` "Reviewer", wins. Omit a null value, and the effort when the
  subagent tool takes none. Give it paths and the issue number, never pasted content.
- Ask the owner through the host's question tool when this session has one, in as few calls as it
  allows, recommended option first: the owner can then answer in the dashboard. Without one, end the turn with the
  questions as its last message, each with its options.
- Keep context small: batch reads, read the spec (`workflow.md` "Spec") by section, run tests with `-q --tb=short`,
  save long output to a file.
- Manual steps for the owner: exact, step by step.
- Issues and PRs follow `workflow.md` "Privacy"; never secrets or personal data. Never push to `main` or force-push;
  merge only through `pr-flow ship` or `merge`, only for `merge:auto`.
- `gh --jq` filters with inner double quotes break in PowerShell: use Bash or ConvertFrom-Json.
- Work outside an issue goes on a branch, unless the owner asks for a small commit on `main` (no push).
