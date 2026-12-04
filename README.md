# claude-mods

A Claude Code plugin marketplace and the setup of the machines that use it.

| Path | What |
| --- | --- |
| [`plugins/gh-status`](plugins/gh-status/README.md) | A pane showing the repo's CI runs, PRs and issues, with Work and Merge buttons. Usable alone. |
| [`plugins/py-flow`](plugins/py-flow/README.md) | The issue-to-PR workflow for uv Python projects: skills, reviewer agents, commands and hooks. |
| [`setup`](#machine-setup) | Shared user settings, machine profiles, a status line and a bootstrap script. |

## Install the plugins

    /plugin marketplace add twzoom/claude-mods
    /plugin install gh-status@claude-mods
    /plugin install py-flow@claude-mods

Turn on auto-update for `claude-mods` in `/plugin` -> Marketplaces. Coming from the old `claude-gh-status`
marketplace: `/plugin marketplace remove claude-gh-status` first.

Then, in each Python project, run `/py-flow:init`. To have gh-status's **Work** button start the workflow, set its
`workPrompt` option to `/py-flow:issue-work #{number}`.

## Machine setup

You need [uv](https://docs.astral.sh/uv/), git and the [GitHub CLI](https://cli.github.com/). Preview, then apply:

    uv run --no-project setup/bootstrap.py --profile personal --dry-run
    uv run --no-project setup/bootstrap.py --profile personal

The bootstrap backs up `~/.claude/settings.json` before changing it and never removes a key. `setup/settings.base.json`
only adds what is missing; a profile's values are set even over existing ones. It ends with the steps left to you.

| Profile | Status line | cache-tax auto keepwarm |
| --- | --- | --- |
| `personal` | installs `setup/statusline.py` (model, context, rate limits, git) | on |
| `work` | never touched | off |

The work profile suits API billing, where the prompt cache lasts five minutes by default. cache-tax assumes a
one-hour cache; setting Claude Code's `promptCacheTtl` to `"1h"` is an option there, which the bootstrap leaves to you.

### Windows and macOS

- Windows: the filetree plugin's `nerd` glyphs need a Nerd Font in the terminal.
- macOS: install the tools with `brew install uv git gh`.
- Enterprise GitHub: `gh auth login --hostname <host>`. `pr-flow` and gh-status work in the repository's own host.

## Develop

    uv sync
    uv run pytest -n auto
    uv run ruff check . && uv run ruff format --check . && uv run pyrefly check
    claude plugin validate plugins/gh-status
    claude plugin validate plugins/py-flow
    claude plugin test plugins/gh-status
    claude --plugin-dir plugins/py-flow
