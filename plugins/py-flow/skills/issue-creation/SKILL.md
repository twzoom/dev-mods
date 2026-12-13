---
name: issue-creation
description: Create a GitHub issue for a bug or a feature from the templates beside this file. Use when the owner reports a bug, asks for a feature, or work needs an issue before planning.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Read `../../PORTABILITY.md` relative to this file first for host equivalents.
Read `AGENTS.md` and run `pr-flow paths` as described there before using any project paths.

First read `<rules>`, the project's own rules (skip it, or a section it lacks, when missing). `pr-flow` is this
plugin's command, available via PATH or the bundled wrappers.

1. Pick a template: `${CLAUDE_SKILL_DIR}/feature.md` or `${CLAUDE_SKILL_DIR}/bug.md`.
2. Fill it in from the conversation, with what `workflow.md` "Issues" asks for. Ask the owner only for what's missing
   or ambiguous (AskUserQuestion), "Decisions needed" included, all in one round; list there only what the owner
   defers. Keep it short; drop unused optional sections.
3. Pick the merge label. The default is `merge:<default_merge>` of `<config>` (`merge:auto` without the
   key); with a `manual` default use `merge:manual` unless the owner asks for `merge:auto` (the criteria below are for an
   `auto` default). `merge:auto`: the PR merges once the local full suite and CI pass; this includes
   small visible changes, which the session checks before merging (`/py-flow:pr-creation`). Use `merge:manual`
   only for larger UI additions (e.g. a new screen), art, live sites, real exported files, workflow changes, other
   things tests and an agent can't verify, or when the owner asks for it; say why in the issue. UI mockups are still
   approved by the owner before UI or template code.
4. Write the body to a scratchpad file and create the issue (keep the quotes: PowerShell needs them):
   ```
   gh issue create --title "<FEATURE|BUG>: <title>" --label <enhancement|bug> --label <merge:auto|merge:manual> --assignee "@me" --body-file <file>
   ```
5. `pr-flow status <n> backlog`. It sets the status when the repository has issue statuses; without them, issues are
   only open or closed, and it says so and succeeds. Never set a status any other way.
6. Return the issue number.

Issues follow `workflow.md` "Privacy"; never secrets or personal data.
