---
name: init
description: Set up py-flow in a project or guide an existing project through an upgrade to the installed version.
allowed-tools: Bash(pr-flow *), Bash(py-check *)
---

Read `../../PORTABILITY.md` relative to this file first for host equivalents.
Read `AGENTS.md` if present and run `pr-flow paths` as described there before using any project paths.

For an upgrade, run only `pr-flow upgrade` from the main checkout. Add `--skip-ci` when
the CI option below is off unless the owner explicitly requests CI. Show the proposed diff and explain
the manual comparisons separately. Keep local content private. Check the project has a checkpoint
including untracked files. Ask for explicit approval of this preview before running its exact
`--apply` command. On refusal stop. On conflicts or stale approval resolve with the owner and
preview again. Never migrate state as part of an upgrade. Report the version, verification and
recovery steps. Repeat the preview with the same options to confirm no changes remain.

Prepare the repository of the current folder. Add only what is missing; never overwrite or rewrite an existing file
without the owner's yes. `<templates>` is `${CLAUDE_PLUGIN_ROOT}/templates`. `pr-flow` is this plugin's command, available via PATH or the bundled wrappers.

**CI** is skipped when the plugin option `ci`, here `${user_config.ci}`, is `false` and the owner's request does not
ask for CI. Skipping covers any CI system: don't add `.github/workflows/ci.yml` or `merge.yml`, don't propose or ask about changes to
CI, and leave the existing CI files untouched. With any other value of the option, or when the request asks for CI,
handle CI as the steps say.

1. **Look.** It must be a git repository (else stop and say so). Read what exists of `pyproject.toml`,
   `prek.toml` (or `.pre-commit-config.yaml`), `_typos.toml`, `.github/workflows/`, `AGENTS.md`, `CLAUDE.md`,
   `<config>`, `<rules>` and the test layout. Stop before writing if either instruction file
   is a symbolic link, hard link or non-regular file. Report the path and leave the target intact.
2. **Own tooling?** A repository that already has its own linter, type checker, test runner, hooks or CI that differ
   from the templates (another build tool, black, mypy, pre-commit, another CI system): don't add the competing files.
   List the differences with what you propose for each, and ask the owner (AskUserQuestion, "keep theirs" first). When
   CI is skipped, leave it out of that list. The workflow needs a uv project with ruff, pyrefly, unref, typos, pytest
   and pytest-xdist; say plainly what would not work without them.
3. **Copy what is missing** (`cp -n <source> <target>` in Bash, without reading the source; not the two CI rows when CI
   is skipped):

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


   `merge.yml` merges `merge:auto` PRs after the workflow named `CI` succeeds on a pull request. Where the project's
   CI has another name, list that in `workflows:`. When `<config>` has `[[check.commands]]` the project's CI doesn't
   run, propose a CI job for them: `ship` no longer runs them.

   Fill only new template placeholders from the repository. Compare existing instructions before
   copying a template. For existing projects, propose a diff and get approval before editing user files.
   Move shared rules from `CLAUDE.md` to `AGENTS.md` without duplicating them. Ask about
   conflicting rules. Keep Claude-specific hooks, permissions, model and effort overrides in `CLAUDE.md`.
   Move a legacy Claude model from the Reviewer section of `<rules>` there as well. Preserve all other
   user content. Ensure `CLAUDE.md` imports `@AGENTS.md` exactly once. Verify both files against the
   originals. If declined, stop before `pr-flow init` could append an unwanted import.
   In the proposed diff, replace legacy py-flow references to `.claude/plans/`,
   `.claude/workflow.toml` and `.claude/workflow.md` with the `plan`, `config` and `rules`
   outputs of `pr-flow paths <n>`. Leave unrelated Claude paths intact.
   Offer `pr-flow migrate` for legacy state only with explicit approval. After migration, rerun
   `pr-flow paths` and verify both instruction files against the resolved paths.
4. **`pyproject.toml`.** Without one, ask the owner before running `uv init`. Add the tool sections of
   `<templates>/pyproject-tools.toml` that are missing, leaving existing sections alone. Name the missing dev
   dependencies and add them with `uv add --dev ...` after the owner's yes. `py-check` expects `[project].name` and
   the package in the `src` folder.
5. **Starter code.** A fresh `uv init --package` fails the checks: its generated `main` breaks the ruff rules, and
   pytest fails without tests. `<package>` is the folder under `src`.
   - Only when the `__init__.py` of `<package>` still holds nothing but the generated `main` that prints a greeting: ask the
     owner, then replace it, keeping the greeting's text:

     ```python
     """The <package> package."""

     import sys


     def main() -> None:
         """Greet."""
         sys.stdout.write("<greeting>\n")
     ```

   - Only when the project has no tests: add `tests/__init__.py`, holding `"""Tests."""`, and
     `tests/test_<package>.py`, a smoke test of something the package really defines. For the generated `main`:

     ```python
     """Smoke test of the package."""

     import <package>


     def test_main() -> None:
         assert callable(<package>.main)
     ```

   Then, if either was done, run `py-check --full` and report what still fails.
6. **GitHub.** Run `pr-flow init`: it creates the merge labels, adds the `.gitignore` entries and writes the starter
   `workflow.toml` if still missing. If it fails (no GitHub remote, `gh` not logged in), report its line and the fix
   (`gh auth login`, for an enterprise host `gh auth login --hostname <host>`); the files above stay.
7. **Report** what was added, what was left alone and why (when CI was skipped, say so, that the plugin option `ci` is
   off, and that `/py-flow:init with CI` sets it up here), and what remains for the owner: fill in
   `<rules>`, set `default_merge` and other keys in `<config>`, `uv run prek install`,
   and commit.
