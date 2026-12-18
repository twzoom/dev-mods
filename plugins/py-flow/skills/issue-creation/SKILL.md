---
name: issue-creation
description: Create a GitHub issue for a bug or a feature from the templates beside this file. Use when the owner reports a bug, asks for a feature, or work needs an issue before planning.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Read `../../PORTABILITY.md` relative to this file only when the host isn't Claude Code or a command is missing.
Read `AGENTS.md`, then run `pr-flow paths`: angle-bracket paths are the values it prints. Stop on a conflict it
reports. Then read `<rules>`, the project's own rules (skip it, or a section it lacks, when missing).

1. **Size.** From the feedback already in the conversation, with no extra reads: small related items in the same area
   become one issue. An item likely to pass about 1,000 changed lines outside tests, prose docs and data files, whose
   parts can each ship on their own, becomes several issues.
2. Fill in `${CLAUDE_SKILL_DIR}/feature.md` or `${CLAUDE_SKILL_DIR}/bug.md`, with what `workflow.md` "Issues" asks
   for. Ask the owner, all in one round, only for facts you lack and about public APIs, stored data, product direction
   and anything hard to undo; "Decisions needed" lists what the owner defers of those. Settle every other choice
   yourself with your recommended option. Keep it short; drop unused optional sections.
3. Pick the merge label. The default is `merge:<default_merge>` of `<config>` (`merge:auto` without the
   key); with a `manual` default use `merge:manual` unless the owner asks for `merge:auto` (the criteria below are for an
   `auto` default). `merge:auto`: the PR merges once CI passes; this includes
   small visible changes, which the session checks before merging (`/py-flow:pr-creation`). Use `merge:manual`
   only for larger UI additions (e.g. a new screen), art, live sites, real exported files, workflow changes, other
   things tests and an agent can't verify, or when the owner asks for it; say why in the issue. A new screen or a
   redesign still needs owner approval on the issue. See `../issue-work/mockups.md` for the small view exception.
4. Run `pr-flow tiers --provision` and use its `repo` for `<repo>` in all GitHub writes, including comments.
   Follow `tiers.md` beside this file. Pick exactly one coding label
   independently of the merge label for each feature or bug. Write the body to a scratchpad file and create the issue
   (keep the quotes for PowerShell).
   ```
   gh issue create --repo <repo> --title "<FEATURE|BUG>: <title>" --label <enhancement|bug> --label <merge:auto|merge:manual> --label <model:balanced|model:balanced+plan|model:strongest> --assignee "@me" --body-file <file>
   ```
   Post the choices you settled as one comment on it headed "Decisions made".
   Record the classification with `--created` as described in `tiers.md`.
5. `pr-flow status <n> backlog`. It sets the status when the repository has issue statuses; without them, issues are
   only open or closed, and it says so and succeeds. Never set a status any other way.
6. Return the issue number.

Issues follow `workflow.md` "Privacy"; never secrets or personal data.
