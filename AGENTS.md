# dev-mods

A public Claude Code plugin marketplace (`.claude-plugin/marketplace.json`) with separate plugins and the owner's
machine setup. See README.md.

## Layout

- `plugins/gh-status/`: GitHub status for Claude Code, Codex and the terminal. Read its [AGENTS.md](plugins/gh-status/AGENTS.md) before changing it.
- `plugins/py-flow/`: the issue workflow. `scripts/` (stdlib), `bin/` wrappers (`sh` and `.cmd`), `hooks/`, `skills/`,
  `agents/`, `templates/`, `tests/`.
- `plugins/agent-events/`: session events for the dashboard. Read its [AGENTS.md](plugins/agent-events/AGENTS.md) before changing it.
- `setup/`: `bootstrap.py` merges `settings.base.json` and `profiles/*.json` into the user settings; `statusline.py`.
- `dashboard/`: local repository dashboard. Read its [AGENTS.md](dashboard/AGENTS.md) before changing it.

## Develop

    uv run pytest -n auto
    uv run ruff check . && uv run ruff format --check . && uv run pyrefly check
    uv run typos
    uv run unref
    uv run pytest plugins/py-flow/tests/test_plugin_files.py

The focused test checks marketplace entries, Codex registration and py-flow version parity.
Run the [gh-status checks](plugins/gh-status/AGENTS.md#checks) for changes to that plugin.
Run the [dashboard checks](dashboard/AGENTS.md#checks) for changes to the dashboard.

## Rules

- **Nothing work-related** (host names, company, repository names) ever goes into this repo.
- Skills, agents and templates are project-independent: new projects use `.agents/workflow.md`.
  Use `pr-flow paths <n>` to locate existing rules, including legacy `.claude/workflow.md`. A test
  holds a list of words they may not contain.
- Python scripts and hooks: stdlib only, Python 3.14 syntax, run with `uv run --no-project --python ">=3.14"`. UTF-8
  explicitly (cp1252 on Windows). Runs on Windows and macOS.
- Keep state outside the plugin installation directory, which changes with each version.
- Use uv only for Python; no `# noqa` or `# pyrefly: ignore`.
- Never run bare `python`, `python3` or `pip`, heredocs and pipes included: a hook blocks the whole command. Use
  `uv run --no-project --python ">=3.14" python -` for scripts, or `uv run python` when the project's packages are needed.
- For every behavior change, bump `version` in the affected plugin's `.claude-plugin/plugin.json`.
  For py-flow, update `plugins/py-flow/.claude-plugin/plugin.json` and `plugins/py-flow/.codex-plugin/plugin.json`
  together in the same commit. Both versions must match.
- Small commits with imperative messages.
