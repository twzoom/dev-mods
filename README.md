# dev-mods

Use py-flow to take a Python project from GitHub issue to pull request in Claude Code, Codex or a standalone agent.
For GitHub status alone, use gh-status in Claude Code, Codex or a terminal.

| Path | What |
| --- | --- |
| [`plugins/gh-status`](plugins/gh-status/README.md) | A pane showing the repo's CI runs, PRs and issues, with Work, Plan and Merge buttons. Usable alone. |
| [`plugins/py-flow`](plugins/py-flow/README.md) | The issue-to-PR workflow for uv Python projects: skills, reviewer agents, commands and hooks. |
| [`plugins/agent-events`](plugins/agent-events/README.md) | A hook recording Claude Code and Codex session events for the dashboard. |
| [`dashboard`](#dashboard) | A local page to start, follow and merge the work of all your repositories, also from your phone. |
| [`setup`](#bootstrap-options) | Shared user settings, machine profiles, a status line and a bootstrap script. |

## Shared prerequisites

Install git and the [GitHub CLI](https://cli.github.com/). Bootstrap and py-flow also use
[uv](https://docs.astral.sh/uv/). For standalone terminal status, install Node.js 24.12+ and skip uv.
Then log in to GitHub:

    gh auth login

- macOS: `brew install uv git gh`.
- Windows: `winget install astral-sh.uv Git.Git GitHub.cli`. The filetree plugin's `nerd` glyphs need a
  [Nerd Font](https://www.nerdfonts.com/) in the terminal.
- Enterprise GitHub: `gh auth login --hostname <host>`. `pr-flow` and gh-status work in the repository's own host.

For standalone skills or optional machine settings, clone this repository once. To check the tools on your PATH, run

    git clone https://github.com/twzoom/dev-mods
    cd dev-mods
    uv run --no-project setup/bootstrap.py --shared

This returns 1 if a tool is missing. It never installs tools, logs in or reads or writes host settings.
Adding `--dry-run` gives the same report.

## Choose your host

The [repository moved to dev-mods](docs/neutral-branding.md). The marketplace name stays
`claude-mods`, so keep using `@claude-mods` in install commands and settings.

Install py-flow once using [Claude Code](#claude-code), [Codex](#codex) or a
[standalone agent](#standalone-agents). Then [set up your project](#set-up-a-new-project).
For status only, follow the [gh-status guide](plugins/gh-status/README.md) and skip project setup.

To update installed `claude-mods` plugins in Claude Code, the Codex CLI and the Antigravity CLI, install
[just](https://just.systems/) with `brew install just` on macOS or
`winget install Casey.Just` on Windows. From the repository root, run `just update`,
then restart open sessions. This uses the CLIs on PATH and leaves the checkout alone. It also installs
`agent-events` where it is missing. For Codex, install Node.js 24 or later. Each update automatically trusts
the hooks of the enabled, installed versions of `agent-events` and `py-flow` from `claude-mods`. It preserves
disabled hooks and leaves other plugins alone. Antigravity imports new user-level Claude plugins with
`agy plugin import claude`, including those from other marketplaces. That command skips existing imports.
With Claude on PATH, the updater also refreshes stale `claude-mods` imports from Claude's installed
copies and checks the resulting versions.
`--tool claude`, `codex` or `antigravity` limits the run. The dashboard runs the same update daily and updates the
CLIs themselves. Its Update all button also pulls this checkout
and restarts the dashboard with what it got.
`just update --dry-run` previews commands without running either CLI, so Claude plugin
names and scopes appear as placeholders. Run `just` to list recipes. For example,
`just bootstrap --shared` runs the shared setup check.

### Claude Code

In Claude Code, install [py-flow](plugins/py-flow/README.md#install). The last command adds the optional status pane.

    /plugin marketplace add twzoom/dev-mods
    /plugin install py-flow@claude-mods
    /plugin install gh-status@claude-mods

Turn on auto-update for `claude-mods` in `/plugin` -> Marketplaces; it is off for third-party marketplaces. Coming
from the old `claude-gh-status` marketplace: `/plugin marketplace remove claude-gh-status` first.

While enabled, py-flow hooks apply in **every** project. They run simple Python commands through
`uv run`, block pip and complex bare invocations, prevent entering
issue worktrees in the main session, and run Ruff on edited project Python files.

[Machine profiles](#bootstrap-options) are optional and affect Claude Code only. To preview the
personal profile (including the status line), then apply it, run from this checkout in a terminal:

    uv run --no-project setup/bootstrap.py --profile personal --dry-run
    uv run --no-project setup/bootstrap.py --profile personal

### Codex

In a terminal, install [py-flow for Codex](plugins/py-flow/README.md#codex):

    codex plugin marketplace add twzoom/dev-mods
    codex plugin add py-flow@claude-mods

Restart Codex, look for `py-flow:issue-plan` in the skills list and inspect and trust the plugin
hooks in `/hooks`. Follow the linked guide for optional planner, researcher and reviewer profiles.
Bootstrap leaves Codex settings alone. See also [gh-status for Codex](plugins/gh-status/README.md#codex-usage).

### Standalone agents

Point the agent's skill search path at this checkout's `plugins/py-flow/skills`. For recursive
loaders, [copy the whole plugin](plugins/py-flow/README.md#standalone-discovery) instead so templates,
scripts and agent instructions stay together. Restart and check for all five skills listed below
(init and the four issue commands). To use `pr-flow` and `py-check` in your shell,
[activate the wrappers](plugins/py-flow/README.md#optional-shell-commands).

### When hooks or reviewers are unavailable

Skill discovery alone does not enable hooks. Without hook coverage, stay in the main checkout,
use `git -C <worktree>` and `uv run --directory <worktree>`, and run `py-check -C <worktree>`
after edits. Use the [absolute wrappers](plugins/py-flow/PORTABILITY.md) if commands are missing.

Without a registered reviewer, give a fresh independent agent the installed
[reviewer instructions](plugins/py-flow/agents/reviewer.md), issue number, base, plan or worktree
and report path. Allow writes only to that report and use `py-check -C <worktree> --no-fix`
for review. If required review cannot run, pause for the owner to arrange it.
See [reviewers and hooks](plugins/py-flow/PORTABILITY.md#reviewers-and-hooks).

## Set up a new project

### Create the project and its GitHub repository

`my-app` is a placeholder name.

    uv init --package my-app
    cd my-app
    git branch -M main
    git add -A
    git commit -m "Start the project"
    gh repo create my-app --private --source . --push

- `--package` creates the `src/my_app/` layout and `[project].name`, which `py-check` expects.
- The workflow branches from `origin/main`, so the branch must be named `main` and be pushed.
- Use `--public` instead of `--private` for a public repository.
- With an existing repository, skip this step.

### Initialize the workflow

Open the agent in the project root. Use the row for your host now and again
[after checking and committing](#work-the-first-issue). Replace `42` with your issue number.

| Host | Initialize | Work an existing issue |
| --- | --- | --- |
| Claude Code | `/py-flow:init` | `/py-flow:issue-work 42` |
| Codex | Ask “Use py-flow:init to set up this project.” | Ask “Use py-flow:issue-work for GitHub issue #42.” |
| Standalone | Ask “Follow plugins/py-flow/skills/init/SKILL.md to initialize this project.” | Ask “Follow plugins/py-flow/skills/issue-work/SKILL.md for issue #42.” |

For standalone prompts, replace `plugins/py-flow` with the absolute path to your installed plugin.

Init copies only what is missing, asks before it changes your own files or adds dependencies, creates the `merge:auto`
and `merge:manual` labels and adds the local workflow folders to `.gitignore`.

| File | What to do with it |
| --- | --- |
| `.agents/workflow.toml` | Script settings; see [Project settings](#project-settings) |
| `.agents/workflow.md` | Your project's rules; see [Project rules](#project-rules) |
| `AGENTS.md` | Describe the project and fill any `<...>` placeholder left |
| `pyproject.toml` | Gets the ruff, pyrefly and pytest sections, and the dev dependencies `prek pyrefly pytest pytest-xdist ruff typos unref` |
| `prek.toml`, `_typos.toml` | Git hooks and spell checker settings |
| `.github/workflows/ci.yml` | Runs the hooks and the full test suite on each pull request |
| `.github/workflows/merge.yml` | Squash-merges a `merge:auto` PR once CI passes; see [PR checks](plugins/py-flow/README.md#pr-checks) |

Keep Claude-specific overrides in `CLAUDE.md` alongside `@AGENTS.md`. Existing `.claude` workflow
files still work. See [layout and migration](plugins/py-flow/README.md#layout-and-migration) before moving them.

With py-flow's `ci` option off (the `work` profile sets that; change it in `/plugin`), init skips CI: it neither adds
nor proposes changes to a CI workflow, leaves an existing one untouched and says so in its report. To set up CI in one
repository anyway, ask for it: `/py-flow:init with CI`.

### Check everything, then commit

The ruff settings enable every rule, so the code `uv init` generated does not pass them, and pytest fails while there
are no tests. In a new project `/py-flow:init` offers to replace that code and adds a smoke test.

Install the git hook, check everything, and push:

    uv run prek install
    git add -A
    uv run prek run --all-files
    uv run pytest -n auto
    git commit -m "Set up the issue workflow"
    git push

### Work the first issue

Start a fresh session in the project root. If you need an issue, ask the agent to use
`issue-creation` with a description of the change. Then use the [host example](#initialize-the-workflow)
with the returned number. The default starter configuration merges the PR once CI passes
unless the issue has a merge label.

In Claude Code, use `/clear` between issues. These are the slash commands:

| Command | What it does |
| --- | --- |
| `/py-flow:issue-creation` | Turns your description of a bug or feature into a GitHub issue |
| `/py-flow:issue-plan <number>` | Optional: your decisions and a plan, without starting the work |
| `/py-flow:issue-work <number>` | Your decisions, plan (or the existing one), worktree, code and review |
| `/py-flow:pr-creation` | Full test suite, push and pull request; `issue-work` ends with it |

With gh-status, `/gh-status` opens the pane, and its **Work**, **Resume** and **Plan** buttons start, resume and plan ahead once `workPrompt`, `resumePrompt` and `planPrompt` are set
(see [gh-status options](#gh-status-options)).

## Dashboard

The dashboard shows every repository in one folder: usage left, what needs you, running agents, pull requests and the next issue
to start. It needs this checkout, Node.js 24, [just](https://just.systems/) and `gh auth login`. From the repository root:

    just dash            # your repositories, on http://127.0.0.1:4180
    just dash --sample   # made-up repositories, to look around

It looks for repositories in the folder that holds this checkout. To use another one, set `root` in `~/.dev-mods/settings.json`.
Stop it with Ctrl+C.

### Use it on your phone

Phone access uses [Tailscale](https://tailscale.com/), so only devices on your own tailnet can reach the dashboard, and only the phones you
pair can open it. The computer has to be on with the dashboard running.

**Set up Tailscale, once**

1. Install Tailscale on the computer: `winget install Tailscale.Tailscale` on Windows, `brew install --cask tailscale-app` on macOS.
   Start it and sign in.
2. Install the Tailscale app on the phone, sign in with the same account and turn it on.
3. In the Tailscale admin console, under [DNS](https://login.tailscale.com/admin/dns), check that **MagicDNS** is on, and turn on
   **HTTPS Certificates**. The certificate puts the names of your computer and tailnet in a public log for good.

**Turn on phone access**

4. Run this from the repository root. It also works while the dashboard is already running:

       just dash --tailscale

   To turn it on at every start, add `"remote": "tailscale"` to `~/.dev-mods/settings.json` and restart the dashboard.
5. Open **Update** in the dashboard. Under **Phone access** it says "On at https://…". If it shows **Allow HTTPS** instead, open that
   link, approve it and wait a minute.

**Pair the phone**

6. Choose **Pair a phone** under **Update** on the computer.
7. Scan the QR code with the phone's camera and tap **Pair this phone**. The code works once, for 10 minutes.
8. Optional: add the page to the home screen with the browser's share menu or menu. It then opens full screen like an app.

To take a phone's access away, choose **Remove** next to it under **Phone access**.

| Message or problem | What to do |
| --- | --- |
| Tailscale was not found, not running, not signed in or turned off | Install it, start it or sign in on the computer. The dashboard tries again every minute |
| This machine has no MagicDNS name | Turn on MagicDNS (step 3) |
| Something else already uses port 443 of Tailscale | `tailscale serve status` shows what. Stop it, as the dashboard needs that port |
| Tailscale Funnel is on for port 443 | Turn Funnel off, as it would make the dashboard public |
| The phone can't open the address | Check that Tailscale is on in the phone, with the same account, and that the computer is awake |

## Options

### Bootstrap options

| Option | Meaning |
| --- | --- |
| `--shared` | Check common tools only. Choose this or a profile. |
| `--profile personal` or `work` | Apply a Claude Code machine profile |
| `--dry-run` | Only report what would change |
| `--claude-dir <folder>` | Settings folder; default `$CLAUDE_CONFIG_DIR`, else `~/.claude` |

| Profile | Status line | cache-tax auto keepwarm | py-flow option `ci` |
| --- | --- | --- | --- |
| `personal` | installs `setup/statusline.py` (model, context, rate limits, git), replacing the one you have | on | on |
| `work` | never touched | off | off: `/py-flow:init` [skips CI](#initialize-the-workflow) |

The work profile suits API billing, where the prompt cache lasts five minutes by default. cache-tax assumes a
one-hour cache; setting Claude Code's `promptCacheTtl` to `"1h"` is an option there, which the bootstrap leaves to you.

`setup/settings.base.json` holds the marketplaces shared by both Claude profiles, plugins (skins, filetree, cache-tax, subagent-progress,
gh-status, py-flow, agent-events) and their options. It only adds what is missing; a profile's values are set even over existing
ones. No key is ever removed, and a file is backed up before it changes. If you delete an old status line script, do
it after the new status line shows.

### Project settings

`.agents/workflow.toml`. Every key is optional, but keep the starter file's `default_merge` unless every issue gets a
merge label. Paths are relative with forward slashes; commands are lists of words. The scripts read the main
checkout's file, never a branch's.

| Key | If not set | Meaning |
| --- | --- | --- |
| `no_ci` | false | Only for repositories without CI: `ship` runs the full suite and merges itself, and empty check results are allowed |
| `default_merge` | an issue without a merge label fails (the starter file sets `"auto"`) | Merge mode of such an issue. `"auto"`: the PR merges once CI passes. `"manual"`: you merge it |
| `[worktree] copy` | nothing | Files or folders copied from the main checkout into a new worktree, such as local config |
| `[worktree] setup` | nothing | Commands run in a new worktree before `uv sync`; placeholders `{root}`, `{worktree}` |
| `[worktree] sync` | `["--all-extras"]` | Arguments after `uv sync` |
| `[test] env` | nothing | Environment variables of the full test suite and `local_only` |
| `[test] local_only` | nothing | pytest arguments naming the tests CI can't run, which `ship` runs locally |
| `[check] tests` | nothing | Extra tests to run for a changed path: `{ "<path>" = ["tests/..."] }` |
| `[[check.commands]]` | nothing | Extra checks such as a web front end's: `name`, `command`, optional `paths`. `py-check` runs one when a changed file is under its paths; `py-check --full` and `pr-flow test` run all. `ship` leaves them to CI (it runs them only with `no_ci`). Run as written at the checkout's root; `npm` finds `npm.cmd` on Windows |
| `[visible] paths` | no UI check | Changes under these paths need a UI check before merging |
| `[visible] app` | no review app | Command starting your app for review and for `pr-flow check`; placeholders `{worktree}`, `{port}` |
| `[visible] review_app` | `app` | Command starting the app `review` and the review link of a `merge:manual` PR use, such as with other arguments; `check` keeps `app` |
| `[visible] screenshots` | none | Screenshot script used by `pr-flow check` |

The comments in the file describe each key in full.

### Project rules

`.agents/workflow.md` is read by the skills and the reviewer. Replace the defaults with your rules, or delete a section
to keep the default behavior. Keep the headings: they are referred to by name.

| Section | What to write |
| --- | --- |
| Spec | Where the project's behavior is described |
| Plan review | Which issues need their plan reviewed before coding |
| Code review | Which changes may skip the code review (small, low-risk ones) |
| Privacy | What must never appear in issues, PRs, commits or tests |
| Issues | What an issue must contain |
| Worktree | Anything to know about setting up a worktree |
| Agent check | How to check visible changes, if `[visible]` is set |
| Stacked PR | Extra steps for a branch built on an unmerged PR |
| Reviewer | Use host defaults. Set Claude model overrides in `CLAUDE.md`. |
| Review checks | What the reviewer must check |

### gh-status options

In Claude Code, change them in `/plugin`, or under `pluginConfigs."gh-status@claude-mods".options` in `~/.claude/settings.json`.

| Option | Plugin default | Shared settings | Meaning |
| --- | --- | --- | --- |
| `workPrompt` | `Work GitHub issue #{number}: {url}` | `/py-flow:issue-work #{number}` | Prompt the **Work** button submits; placeholders `{number} {title} {url} {repo}` |
| `resumePrompt` | `Resume GitHub issue #{number}: {url}` | `/py-flow:issue-work resume #{number}` | Prompt the **Resume** button (on issues in work) submits; same placeholders |
| `planPrompt` | `Plan GitHub issue #{number}: {url}. Write the plan only; don't start the work.` | `/py-flow:issue-plan #{number}` | Prompt the **Plan** button submits: a plan without starting the work; same placeholders |
| `ciRuns` | 8 | 4 | How many CI runs to list |
| `refreshSeconds` | 60 | 10 | Refresh interval in seconds |
| `mergeMethod` | `squash` | `squash` | `squash`, `merge` or `rebase` |
| `deleteBranch` | true | true | Delete the branch when the **Merge** button merges |

"Shared settings" is what the bootstrap adds where you have no value of your own.

### Permissions

In Claude Code, a plugin cannot ship allow rules. The py-flow skills allow `pr-flow` and `py-check` themselves; to allow them outside
the skills too (such as for the reviewer agent), add to the project's `.claude/settings.json`:

```json
{
  "permissions": {
    "allow": ["Bash(pr-flow *)", "Bash(py-check *)"]
  }
}
```

## Pull requests from forks

In this repository, CI runs on `pull_request` with read-only access to the code. We avoid
`pull_request_target` because it runs in the trusted base repository and bypasses fork approval.
The Merge workflow has write access, but its job runs only when the CI run's head repository
matches this repository. **Fork pull requests never auto-merge**, even with passing CI and
the `merge:auto` label.

The owner must configure [GitHub Actions settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository)
under **Settings → Actions → General**. Tests cannot enforce these settings.

1. For a public repository, under **Approval for running fork pull request workflows from contributors**,
   select **Require approval for all external contributors** and save. For a private repository
   with fork runs enabled, require approval for fork pull request workflows and keep write
   tokens and secrets disabled for forks.
2. Under **Workflow permissions**, select **Read repository contents and packages permissions**.
   Leave **Allow GitHub Actions to create and approve pull requests** unchecked and save.

Review the proposed changes, including workflow edits, before approving an external contributor's
run. Approval allows CI to use a runner and leaves the merge decision to a maintainer.

## Develop

    uv sync
    uv run pytest -n auto
    uv run ruff check . && uv run ruff format --check . && uv run pyrefly check
    uv run typos
    uv run unref
    claude plugin validate plugins/agent-events
    claude plugin validate plugins/gh-status
    claude plugin validate plugins/py-flow
    claude plugin test plugins/gh-status
    claude --plugin-dir plugins/py-flow
