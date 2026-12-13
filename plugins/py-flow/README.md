# py-flow

An issue-to-PR workflow for Python projects built with uv: one GitHub issue, worktree, pull request and Claude Code
session at a time, with reviewer subagents for the plan and the code. The tools are uv, ruff, pyrefly, unref (dead
code), prek, typos and pytest (with pytest-xdist).

## PR checks

`pr-flow open` and `ship` wait after each push. Manual PRs stay open for review.
`merge` independently checks the current head alongside the local suite and UI gates.
GitHub checks and commit statuses must settle for two polls ten seconds apart. Skipped and neutral
jobs are allowed. Empty or pending results wait up to 30 minutes. Cancellation, unknown results,
potentially truncated lists (100 or more checks), API errors and head changes block completion.
Inspect linked failures, fix and run local checks, then ship again. Sweep includes open failures
alongside its merged PR report.

Only in repositories without CI, set top-level `no_ci = true` in the main checkout's
`.claude/workflow.toml`. This allows an empty check list. Registered checks still count.
The init option for installing CI is independent.

## Install

    /plugin marketplace add twzoom/claude-mods
    /plugin install py-flow@claude-mods

It needs `uv`, `git` and `gh` (logged in; for an enterprise host `gh auth login --hostname <host>`). The plugin's
scripts run on Python 3.14 or newer, which uv fetches when it is missing; your project may use any version.

## What it ships

| Part | Names |
| --- | --- |
| Skills | `/py-flow:init`, `/py-flow:issue-creation`, `/py-flow:issue-plan`, `/py-flow:issue-work`, `/py-flow:pr-creation` |
| Agents | `py-flow:reviewer`, `py-flow:researcher` |
| Commands (on the Bash tool's `PATH`) | `pr-flow`, `py-check`, `py-usage` |
| Hooks | block bare `pytest`, `python`, `pip`, `ruff` and the like; keep the main session's shell out of worktrees; keep the reviewer from committing, pushing or merging; ruff-fix each edited Python file of a project with a `pyproject.toml` |

The hooks are on in every project while the plugin is enabled.

## Set up a project

Run `/py-flow:init` in the repository. It copies only what is missing (`.claude/workflow.toml`,
`.claude/workflow.md`, `prek.toml`, `_typos.toml`, the `pyproject.toml` tool sections, a CI workflow and a
`CLAUDE.md` skeleton), proposes the differences where the repository has its own tooling, and runs `pr-flow init`
(merge labels and `.gitignore` entries). In a fresh `uv init --package` project it also offers to replace the generated
`main`, which fails the ruff rules, and adds a smoke test when there are no tests.

The plugin option `ci` (on by default; change it in `/plugin`) decides whether init handles CI. When it is off, init
neither adds nor proposes changes to a CI workflow, leaves an existing one untouched and reports that CI was skipped;
`/py-flow:init with CI` sets it up anyway.

- `.claude/workflow.toml`: settings the scripts read; every key is explained in the file.
- `.claude/workflow.md`: the project's own rules, which the skills and the reviewer read first.

`py-check` and the test selection expect `[project].name` in `pyproject.toml` and the package under `src/`. Test
files are those under `tests/` and under pytest's `testpaths` of `pyproject.toml`. A change selects the test files
that import it, also through helper modules in those folders; imports in `conftest.py` are not followed (map such a
module in `[check] tests`).

A project set up with a py-flow version before 0.5.0 needs unref: run `uv add --dev unref` and add the `unref` hook
of the template `prek.toml`. Until the dependency is there, `py-check` fails. In a library, unref reports public names
nothing in the project uses: list them in the module's `__all__` or in `[tool.unref] used-names`.

## Permissions

A plugin cannot ship allow rules. The skills allow `pr-flow` and `py-check` themselves; to allow them outside the
skills too (such as for the reviewer agent), add to the project's `.claude/settings.json`:

```json
{
  "permissions": {
    "allow": ["Bash(pr-flow *)", "Bash(py-check *)"]
  }
}
```

## Windows and macOS

Both are supported. Each command ships as an `sh` script (macOS, Git Bash) and a `.cmd` (PowerShell). On Windows,
never `cd` the main session into an issue worktree: Windows cannot delete a folder a shell sits in.

## Updates

Updates arrive when the version in `.claude-plugin/plugin.json` changes. Auto-update is off for third-party
marketplaces until you turn it on in `/plugin` -> Marketplaces.
