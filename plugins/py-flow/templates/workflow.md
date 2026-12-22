# Project rules of the issue workflow

The `py-flow` skills and the reviewer agent are project-independent; they read this file first and refer to its
sections by name. Settings that scripts read are in `workflow.toml`. Replace the defaults below with this project's
rules, or delete a section to keep the default behavior.

## Spec

`README.md` describes what the project does and how to set it up.

## Plan review

Only for a migration or anything that deletes data. Plans themselves come from the planner subagent when an issue
changes stored data or a public API, or is a migration or deletes data. The session plans the others itself, in a
plan file when they need more than one commit.

## Code review

Needed, except for a change that meets all of these: at most 100 changed lines outside tests and prose docs; a
behavior change has a test; no change to public APIs, stored data, security or privacy, dependencies, CI, or the
instructions agents follow; and `py-check` passes. One pass, then one check of the fixes when a BLOCKING finding
changed more than tests and prose docs.

## Privacy

- No secrets, credentials or personal data in issues, PRs, commits or tests.
- Tests and checks use made-up data, never real user data.

## Issues

- A bug's "Context" names the commit or version and the operating system.

## Worktree

`pr-flow start` sets up the worktree as `[worktree]` of `workflow.toml` says, then runs `uv sync`.

## Agent check

None: `workflow.toml` has no `[visible]` section.

## Stacked PR

No steps beyond the ones in the skill.

## Reviewer

The reviewer runs on the model of its tier (`[models]` in `workflow.toml`). Only a model named here or in the
host's own instructions overrides it.

## Review checks

- The project's rules in `AGENTS.md`.
