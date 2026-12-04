---
name: init
description: Prepare the current repository for the py-flow issue workflow, copying only what is missing and proposing differences where it already has its own tooling. Use when the owner says to set up or initialize py-flow in a project.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Prepare the repository of the current folder. Add only what is missing; never overwrite or rewrite an existing file
without the owner's yes. `<templates>` is `${CLAUDE_PLUGIN_ROOT}/templates`. `pr-flow` is this plugin's command, on
the Bash tool's `PATH`.

1. **Look.** It must be a git repository (else stop and say so). Read what exists of `pyproject.toml`,
   `prek.toml` (or `.pre-commit-config.yaml`), `_typos.toml`, `.github/workflows/`, `CLAUDE.md`,
   `.claude/workflow.toml`, `.claude/workflow.md` and the test layout.
2. **Own tooling?** A repository that already has its own linter, type checker, test runner, hooks or CI that differ
   from the templates (another build tool, black, mypy, pre-commit, another CI system): don't add the competing files.
   List the differences with what you propose for each, and ask the owner (AskUserQuestion, "keep theirs" first). The
   workflow needs a uv project with ruff, pyrefly, typos, pytest and pytest-xdist; say plainly what would not work
   without them.
3. **Copy what is missing** (Read the source, then Write the target):

   | Target | Source |
   | --- | --- |
   | `.claude/workflow.toml` | `${CLAUDE_PLUGIN_ROOT}/scripts/workflow.starter.toml` |
   | `.claude/workflow.md` | `<templates>/workflow.md` |
   | `prek.toml` | `<templates>/prek.toml` |
   | `_typos.toml` | `<templates>/_typos.toml` |
   | `.github/workflows/ci.yml` | `<templates>/ci.yml` |
   | `CLAUDE.md` | `<templates>/CLAUDE.template.md` |

   Fill the `<...>` placeholders of `CLAUDE.md` from the repository; ask when you can't tell.
4. **`pyproject.toml`.** Without one, ask the owner before running `uv init`. Add the tool sections of
   `<templates>/pyproject-tools.toml` that are missing, leaving existing sections alone. Name the missing dev
   dependencies and add them with `uv add --dev ...` after the owner's yes. `py-check` expects `[project].name` and
   the package in the `src` folder.
5. **GitHub.** Run `pr-flow init`: it creates the merge labels, adds the `.gitignore` entries and writes the starter
   `workflow.toml` if still missing. If it fails (no GitHub remote, `gh` not logged in), report its line and the fix
   (`gh auth login`, for an enterprise host `gh auth login --hostname <host>`); the files above stay.
6. **Report** what was added, what was left alone and why, and what remains for the owner: fill in
   `.claude/workflow.md`, set `default_merge` and other keys in `.claude/workflow.toml`, `uv run prek install`,
   and commit.
