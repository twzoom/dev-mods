---
name: init
description: Set up py-flow, upgrade a project or migrate py-flow model labels for all open issues.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Read `../../PORTABILITY.md` relative to this file only when the host isn't Claude Code or a command is missing.
Read `AGENTS.md` if present, then run `pr-flow paths`: angle-bracket paths are the values it prints. Stop on a
conflict.

**CI** is skipped when the plugin option `ci`, here `${user_config.ci}`, is `false` and the request doesn't ask for
CI: don't add `ci.yml` or `merge.yml`, don't propose or ask about changes to any CI system, leave CI files untouched.

For "migrate model labels", follow only "Migrate all model labels" in `../issue-creation/tiers.md`
relative to this file and stop. For an upgrade, follow `${CLAUDE_SKILL_DIR}/upgrade.md` instead of the steps below.

Prepare the repository of the current folder. Add only what is missing; never overwrite or rewrite an existing file
without the owner's yes. `<templates>` is `${CLAUDE_PLUGIN_ROOT}/templates`.

1. **Look.** It must be a git repository (else stop). Read what exists of `pyproject.toml`, `prek.toml` (or
   `.pre-commit-config.yaml`), `_typos.toml`, `.github/workflows/`, `AGENTS.md`, `CLAUDE.md`, `<config>`, `<rules>`
   and the test layout. An instruction file that is a symbolic link, hard link or non-regular file: stop, report the
   path and leave the target intact.
2. **Own tooling?** Where the repository has its own linter, type checker, test runner, hooks or CI that differ from
   the templates, don't add competing files: list each difference with your proposal and ask the owner ("keep theirs"
   first). The workflow needs a uv project with ruff, pyrefly, unref, typos, pytest and pytest-xdist; say what would
   not work without them.
3. **Copy what is missing** (`cp -n <source> <target>` in Bash, without reading the source):

   | Target | Source |
   | --- | --- |
   | `<config>` | `${CLAUDE_PLUGIN_ROOT}/scripts/workflow.starter.toml` |
   | `<rules>` | `<templates>/workflow.md` |
   | `prek.toml` | `<templates>/prek.toml` |
   | `_typos.toml` | `<templates>/_typos.toml` |
   | `.github/workflows/ci.yml` | `<templates>/ci.yml` |
   | `.github/workflows/merge.yml` | `<templates>/merge.yml` |
   | `AGENTS.md` | `<templates>/AGENTS.template.md` |
   | `CLAUDE.md` | `<templates>/CLAUDE.template.md` |

   `merge.yml` merges `merge:auto` PRs after the workflow named `CI` succeeds; another name goes in `workflows:`. For
   `[[check.commands]]` the project's CI doesn't run, propose a CI job: `ship` doesn't run them.

   Fill only new template placeholders from the repository. For existing files, propose a diff and get approval.
   Move shared rules from `CLAUDE.md` to `AGENTS.md` without duplicating them, asking about conflicts. Keep
   Claude-specific hooks, permissions, model and effort overrides in `CLAUDE.md`, and move a legacy Claude model from
   the Reviewer section of `<rules>` there. Preserve all other content. `CLAUDE.md` imports `@AGENTS.md` exactly once.
   Verify both files against the originals. If declined, stop before `pr-flow init` could append an unwanted import.
   In the diff, replace legacy py-flow references to `.claude/plans/`, `.claude/workflow.toml` and
   `.claude/workflow.md` with the `plan`, `config` and `rules` outputs of `pr-flow paths <n>`; leave other Claude
   paths. Offer `pr-flow migrate` for legacy state only with explicit approval; afterwards rerun `pr-flow paths` and
   verify both instruction files against the resolved paths.
4. **`pyproject.toml`.** Without one, ask before running `uv init`. Add the missing tool sections of
   `<templates>/pyproject-tools.toml`, leaving existing ones alone. Name the missing dev dependencies and `uv add --dev`
   them after the owner's yes. `py-check` expects `[project].name` and the package in the `src` folder.
5. **Starter code.** Only for a fresh `uv init --package` (a generated `main`) or a project without tests: follow
   `${CLAUDE_SKILL_DIR}/starter.md`.
6. **GitHub.** Run `pr-flow init` for merge and model labels, `.gitignore` entries and a starter `workflow.toml` if missing. If it
   fails, report its line and the fix (`gh auth login`, with `--hostname <host>` for an enterprise host).
7. **Report** what was added, what was left alone and why (CI skipped: the option is off, and
   `/py-flow:init with CI` sets it up), and what remains for the owner: fill in `<rules>`, set `default_merge` and
   other keys in `<config>`, `uv run prek install` and commit.

Offer two independent choices even on a current installation. Ask before each change. Only on an explicit yes,
run the corresponding command from the main checkout and report its result. Approval of a preview covers neither.

- Restore Claude's working directory after each command by setting CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1
  in .claude/settings.local.json with **pr-flow preferences --restore-directory**.
- Enable GitHub's Automatically delete head branches for origin with **pr-flow preferences --delete-heads**.
