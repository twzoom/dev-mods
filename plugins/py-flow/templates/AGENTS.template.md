# AGENTS.md

<One or two sentences describing this project.>

## Workflow

Use py-flow for one issue per branch and worktree. Run `pr-flow paths <n>` from the main checkout
to find the project's rules, settings, local plan and worktree. Read the rules before starting.
Use the issue-work skill for implementation and pr-creation for shipping. Use issue-plan to plan ahead.
Use independent reviewers when required by the workflow.

## Rules

- Run `py-check` while coding. CI runs the full suite and `ship` only what CI cannot. Add regression tests for fixes
  and tests for new behavior. Never bypass hooks.
- Use uv for Python commands. Write commit messages to a file and use `git commit -F <file>`.

## Gotchas

<What a newcomer would get wrong.>
