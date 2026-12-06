# claude-mods

A public Claude Code plugin marketplace (`.claude-plugin/marketplace.json`) with two separate plugins and the owner's
machine setup. See README.md.

## Layout

- `plugins/gh-status/`: a mod (TypeScript). Read its `CLAUDE.md` before changing it.
- `plugins/py-flow/`: the issue workflow. `scripts/` (stdlib), `bin/` wrappers (`sh` and `.cmd`), `hooks/`, `skills/`,
  `agents/`, `templates/`, `tests/`.
- `setup/`: `bootstrap.py` merges `settings.base.json` and `profiles/*.json` into the user settings; `statusline.py`.

## Develop

    uv run pytest -n auto
    uv run ruff check . && uv run ruff format --check . && uv run pyrefly check
    uv run typos
    uv run unref
    claude plugin validate plugins/py-flow

## Rules

- **Nothing work-related** (host names, company, repository names) ever goes into this public repo.
- Skills, agents and templates are project-independent: a project's rules live in its `.claude/workflow.md`. A test
  holds a list of words they may not contain.
- Scripts and hooks: stdlib only, Python 3.14 syntax, run with `uv run --no-project --python ">=3.14"`. UTF-8
  explicitly (cp1252 on Windows). Runs on Windows and macOS.
- Never write state under `${CLAUDE_PLUGIN_ROOT}`: it changes with each version.
- uv only; no `# noqa` or `# pyrefly: ignore`.
- Bump a plugin's `version` in its `.claude-plugin/plugin.json` with every change of its behavior.
- Small commits with imperative messages.
