# py-flow

An issue-to-PR workflow for Python projects built with uv: one GitHub issue, worktree, pull request and agent
session at a time, with a planner subagent for issues that change stored data or a public API and a reviewer subagent for the code. The tools are uv, ruff, pyrefly, unref (dead
code), prek, typos and pytest (with pytest-xdist).

## PR checks

CI is the full-suite gate, and no session waits for it. `pr-flow ship` runs only the tests CI can't run (`[test]
local_only` in `workflow.toml`), pushes, opens the PR and returns. The merge workflow
([templates/merge.yml](templates/merge.yml), `.github/workflows/merge.yml` in your project) then squash-merges a
`merge:auto` PR when the `CI` run succeeds: only the tested commit, only with every check successful, skipped or
neutral (it waits up to 10 minutes for pending ones), and only when it contains `origin/main`. Anything else leaves
the PR open. A red run is reported by the next `pr-flow sweep`, which also names green `merge:auto` PRs that are
still open.

`ship` and `open` push a branch for `main` only when it contains `origin/main`, so the second of two PRs that change the
same lines takes the first one in. A pushed `merge:auto` PR can merge by itself, so they also check the local tests and
the UI check before the push. `[[check.commands]]` are left to CI: add them to your CI workflow. `ship` names them as a
reminder.

`pr-flow merge <n>` is the by-hand fallback: it waits up to 30 minutes for the checks and applies the same gates. Use
it when:

- the project has no merge workflow on `main` (`ship` says so);
- nothing new was pushed, so no CI run starts again;
- the PR changes `.github/workflows/`, which the workflow's token may not be allowed to merge;
- a merge must start `on: push` workflows, such as a deployment: merges by `GITHUB_TOKEN` start none. A project that
  always needs that gives the merge job its own token.

Further pull request workflows belong in the merge workflow's `workflows:` list.

Only in repositories without CI, set top-level `no_ci = true` in the main checkout's
`.agents/workflow.toml`. `ship` then runs the full suite and the `[[check.commands]]` itself and merges. This allows
an empty check list. Registered checks still count. The init option for installing CI is independent.

## Install

    /plugin marketplace add twzoom/dev-mods
    /plugin install py-flow@claude-mods

It needs `uv`, `git` and `gh` (logged in; for an enterprise host `gh auth login --hostname <host>`). The plugin's
scripts run on Python 3.14 or newer, which uv fetches when it is missing; your project may use any version.

### Codex

Use the same marketplace as Claude Code. In a terminal run

    codex plugin marketplace add twzoom/dev-mods
    codex plugin add py-flow@claude-mods

Restart the agent and look for `py-flow:issue-plan` in the skills list. Inspect and trust the
plugin hooks in `/hooks`. Register the optional [planner, researcher and reviewer profiles](PORTABILITY.md#agent-invocation)
with `pr-flow profiles install --scope project` or `--scope user`. Run `pr-flow profiles check`
after upgrades; after an upgrade to 0.18.0 it fails until you install again, which adds the planner.
Skill discovery alone activates neither protection. Standalone users can
[delegate the roles directly](PORTABILITY.md#agent-invocation).

### Standalone discovery

For a recursive skill loader, copy the entire `plugins/py-flow` directory into an unused
`py-flow` folder under its skills root (for example `~/.codex/skills/py-flow`). For a loader
that accepts a search directory, point it at the checkout's `plugins/py-flow/skills`.
Keep the adjacent templates, scripts, agent and wrappers. Choose one discovery method per host
to avoid duplicate skills. Restart and verify init, issue-creation, issue-plan, issue-work and pr-creation.

### Optional shell commands

Use a stable checkout of this repository. Set the absolute path below to its plugin directory.
Activate in the shell that launches the agent. Repeat in new shells as needed. This changes
only the session PATH and child processes. Closing the shell undoes it.

Windows PowerShell

    $flow = 'C:\path to\dev-mods\plugins\py-flow'
    . "$flow\activate.ps1"
    Get-Command pr-flow, py-check

macOS (zsh or Bash)

    flow="$HOME/dev/dev-mods/plugins/py-flow"
    source "$flow/activate.sh" "$flow"
    command -v pr-flow py-check

From another project's checkout, activate twice, confirm both paths are under that bin directory,
then run `pr-flow --help` and `py-check --help`. Both should print usage. For an already running
agent use the absolute wrappers in [host equivalents](PORTABILITY.md).

### Clean installation smoke test

CI runs `uv run pytest -rs plugins/py-flow/tests/test_installation.py` on Windows and macOS
as part of the suite. It copies the plugin into temporary Claude and Codex cache layouts and
a standalone skills tree, checks the five skill names and runs all three native wrappers
from a disposable Git project. It checks both shared and legacy workflow paths.

The two CLI installs report **skipped** by default. With the relevant CLI on PATH, set
`PY_FLOW_TEST_CLAUDE=1` or `PY_FLOW_TEST_CODEX=1` in the test process environment and run
the command above. Each enabled test uses the local marketplace and an empty temporary
home. A missing CLI or failed install fails that test. A pass verifies files and commands
only. CI leaves authenticated discovery **unverified**.

For live verification, use a disposable account and shell with CLAUDE_CONFIG_DIR and
CODEX_HOME pointing at separate empty directories. Run `claude plugin marketplace add <absolute checkout>`
and `claude plugin install py-flow@claude-mods`, or the Codex commands above with the
absolute checkout in place of the GitHub slug. For standalone, use another empty home
and the copy instructions above. Sign in to the host as needed, restart it and confirm
each of the five skills appears once. In a disposable project with GitHub read access,
ask for a read-only issue-plan draft for an existing issue. Expect a draft in chat,
unchanged git status and no GitHub writes. Record each host result separately as
passed, failed or skipped with a reason.

## What it ships

| Part | Names |
| --- | --- |
| Skills | `/py-flow:init`, `/py-flow:issue-creation`, `/py-flow:issue-plan`, `/py-flow:issue-work`, `/py-flow:pr-creation` |
| Agents | `py-flow:planner`, `py-flow:reviewer`, `py-flow:researcher` |
| Commands (on the Bash tool's `PATH`) | `pr-flow`, `py-check`, `py-usage` |
| Hooks | Run simple Python commands through uv, keep the planner and reviewer from committing, pushing, merging or discarding work through git, and run Ruff on edited project Python files. |

Claude Code and current Codex can prefix a single bare `python` (including version suffixes),
`pytest`, `ruff`, `pyrefly`, `mutmut` or `prek` command with `uv run`. For example,
`pytest -q` becomes `uv run pytest -q`. Use uv explicitly in chains, wrappers and nested
shells. The hook blocks bare tools on unrecognized hosts and rejects pip even through uv.
It skips quoted prose and heredoc bodies. Shell parsing is best effort.

Check hook availability and trust for the current host before relying on these safeguards.

## Reviewing mockups on a phone

Agents build new screens straight from the issue. To see a design first, ask for mockups in the
issue or the conversation. Then open the latest **Mockups** comment on the issue in GitHub and
tap a board to enlarge it. Reply on the issue to approve that revision or request changes.
The agent reads your reply before continuing UI work. A revised preview needs a new approval.

The agent keeps HTML local and renders each board to PNG. For a small view it can build just
that view first and use real screenshots from `pr-flow check`. Both paths use only test data.
Publication needs permission to write repository contents and comment on issues. Images stay
in numbered issue folders on the separate orphan `mockups` branch after merge. Never merge
that branch. Each comment links to its own commit so older previews remain available.

## Layout and migration

Start in the main checkout. Run `pr-flow paths 34` to see where each agent will find issue 34.
Omit the number for project settings and rules. Existing items in `.agents` or `.claude` take
precedence individually. Missing items follow `workflow.toml`, then `workflow.md`, then `.agents`.
If the same item exists in both, compare the reported paths and reconcile them before retrying.
No command moves state implicitly.

To opt in, close review apps and shells in worktrees. Run `pr-flow migrate` from the main checkout.
It checks for conflicts first, adds ignore entries, moves workflow files, numbered plans and reviews,
sweep history, mockups and app records, and uses `git worktree move` for registered numbered
worktrees on matching issue branches. Other host files stay put. If a move fails, fix the reported
problem and rerun. Completed moves stay in place. Review and commit the tracked path changes and
review `AGENTS.md`, `CLAUDE.md` and project scripts for old paths. Use `pr-flow paths` to resolve them. Recreate path-dependent virtual environments as needed.

Run the init skill to review shared prose and move it into `AGENTS.md`. The standalone `pr-flow init`
only seeds missing instructions and adds a missing import. It leaves existing prose intact.
A project can keep the following in `CLAUDE.md`:

```text
@AGENTS.md

## Claude reviewer

Reviewer model: opus
```

Claude uses this override before a Reviewer model in workflow.md and before the model tiers below.

## Models

Each role runs on a tier: `plan` and `review` on `strongest`, `code` on `balanced`, `research` on `fast`. Change a
role in the project's `workflow.toml`:

```toml
[models]
review = { tier = "balanced", effort = "high" }
```

py-flow maps the tiers to a model and effort per host (Claude Code: `opus` at high, `sonnet` at medium, `haiku` at
medium). An override that names only a model keeps the tier's effort. To change the mapping on your machine,
for example on a small plan, write `~/.py-flow/models.toml`:

```toml
[claude]
strongest = "sonnet"

[codex]
fast = { model = "gpt-6-luna", effort = "low" }
```

An effort applies only where the host's subagent tool takes one (Claude Code 2.1.292 or later, and Codex).
Claude values are the aliases its subagent tool takes, not full `claude-...` model IDs. `pr-flow model <role>` prints
what a role gets; `--host codex` asks for Codex. The skills pass it when they start a subagent. The coding session uses the issue recommendation described below.

### Coding labels and migration

Choose one label when creating a feature or bug. Evaluate implementation after agreeing on the design.

| Label | Coding tier | For |
| --- | --- | --- |
| `model:balanced` | balanced | Routine implementation |
| `model:strongest` | strongest | Sustained reasoning or difficult debugging |

The label says nothing about planning: `issue-work` decides on a separate planner when the work starts.

Explicit project `[models].code` tier and effort win. Otherwise the label selects a tier, with
user mapping overrides and host defaults.
A launch override selects a configured pair for one session. Planner, reviewer and researcher
settings stay independent. An existing plan or worktree takes priority on resume.

To migrate, run `/py-flow:init migrate model labels` in Claude Code or ask Codex to
**migrate py-flow model labels for all open issues** in the main checkout. Use the same request
to rerun. The skill provisions missing labels, goes through all open issues and assesses unlabeled
issues using the creation rubric. It converts workhorse and balanced+plan to balanced
and frontier to strongest.

py-flow never changes a current model label by itself, also when the requirements change. Edit the label
on GitHub or ask a session to assess the issue again, and leave exactly one. Versions before 0.34 kept a
managed comment about the label on each issue; nothing reads it anymore, so it can stay or be deleted.

### Starting work

Use gh-status Work or Resume, or start a session yourself. Preview issue 42 with
`pr-flow coding 42 --host codex` (use `--host claude` for Claude). The first choice is
the recommendation. Without exactly one model label it is the balanced tier. Ask the session to work
the issue. Labels never stop work: a session running another model or effort goes on.

The panes open a separate interactive CLI on Windows or macOS with the chosen model and effort. The
installed executable must be on PATH. macOS may request permission to control Terminal. Reopen Work
or Resume after changing settings or labels. A new session recovers issue context from GitHub, the
worktree and the plan, without copying chat history.

`--launch` takes `work`, `resume` or `plan`. With `--background` no window opens. Claude starts as a
background session named `<repo>-<issue>`, and the result's `session` is the ID for `claude attach`,
`claude stop` and `claude logs`. Codex has no background mode of its own: the result's `thread` holds the
checked folder, model, effort, prompt and name for the caller's app-server to start.
Claude needs the main checkout to be trusted: run `claude` there once.

`pr-flow session --host claude --repo <owner>/<repo> --prompt=<text>` starts a session without an issue or a window in the
main checkout, with the host's own model and effort unless `--model` or `--effort` names another one. The prompt is optional
and sent as it is; what `--context` holds follows it. The session is named `<repo>: <start of the prompt>`. For Codex the
result's `thread` holds the folder, prompt and name to start, and the model and effort if they were given.

Such a session also gets standing instructions beside its prompt, which no title or transcript shows. A prompt that asks for
a change becomes an issue, and the agent starts work on it without asking for a go-ahead. When it becomes several issues, the
agent creates all of them and starts the first one. A prompt that asks to create an issue starts it too, unless it says not
to, such as "don't start it" or "only create the issue". Open questions for you come first. What your prompt says goes
before these instructions, and a question gets only an answer. For Codex they are the `instructions` of `thread`, to be sent
as the `developerInstructions` of `thread/start`. In such a session they take the place of `developer_instructions` in your
Codex config.

## Set up a project

For an existing project, use `/py-flow:init upgrade` or run `pr-flow upgrade` in the main
checkout. Use `--skip-ci` to exclude CI. The skill does this when the CI option is off unless
you request CI. Review the local diff privately and checkpoint all affected files, including untracked
ones. Stop there to cancel. Run the printed `pr-flow upgrade --apply <digest>` only for a
preview you approve. Changed inputs require a new preview.

The first upgrade treats projects without a version comment in `workflow.toml` as unversioned.
It records the installed version there, keeps legacy and mixed paths in place, adds missing
instructions and rules, and refreshes matching stock templates. Absent CI and hooks stay absent, except `merge.yml`, which is proposed beside a CI workflow named `CI` that runs on
`pull_request` (not with `--skip-ci` or `no_ci`).
Manual comparisons show how custom files differ from the release. Keep your overrides and
port relevant changes by hand, including moving shared guidance into AGENTS.md. Check
placeholders, run `pr-flow paths`, repeat the preview and run `py-check --full`.
If interrupted, restore affected files from the checkpoint and remove only newly created files.

Run `/py-flow:init` in the repository. It copies only what is missing (`.agents/workflow.toml`,
`.agents/workflow.md`, `prek.toml`, `_typos.toml`, the `pyproject.toml` tool sections, a CI workflow and a
shared `AGENTS.md` with a `CLAUDE.md` import; CI means `ci.yml` and `merge.yml`), proposes the differences where the repository has its own tooling, and runs `pr-flow init`
(merge labels, coding labels and `.gitignore` entries). In a fresh `uv init --package` project it also offers to replace the generated
`main`, which fails the ruff rules, and adds a smoke test when there are no tests.

The plugin option `ci` (on by default; change it in `/plugin`) decides whether init handles CI. When it is off, init
neither adds nor proposes changes to a CI workflow, leaves an existing one untouched and reports that CI was skipped;
`/py-flow:init with CI` sets it up anyway.

- `.agents/workflow.toml`: settings the scripts read; every key is explained in the file.
- `.agents/workflow.md`: the project's own rules, which the skills, planner and reviewer read first.

`py-check` and the test selection expect `[project].name` in `pyproject.toml` and the package under `src/`. Test
files are those under `tests/` and under pytest's `testpaths` of `pyproject.toml`. A change selects the test files
that import it, also through helper modules in those folders; imports in `conftest.py` are not followed (map such a
module in `[check] tests`).

A project set up with a py-flow version before 0.5.0 needs unref: run `uv add --dev unref` and add the `unref` hook
of the template `prek.toml`. Until the dependency is there, `py-check` fails. In a library, unref reports public names
nothing in the project uses: list them in the module's `__all__` or in `[tool.unref] used-names`.

## Permissions

A plugin cannot ship allow rules. The skills allow `pr-flow` and `py-check` themselves; to allow them outside the
skills too (such as for the planner and reviewer agents), add to the project's `.claude/settings.json`:

```json
{
  "permissions": {
    "allow": ["Bash(pr-flow *)", "Bash(py-check *)"]
  }
}
```

## Token usage

Run `py-usage` from the main checkout for Claude's agent totals. Add `--issues` for whole issues: main sessions and their
subagents, with input and output tokens. A main session counts under one issue, from its `issue-work` or
`issue-plan` invocation or its `pr-flow` commands; those without a number go under `?`.
Use `py-usage --host codex` for separate session totals from `$CODEX_HOME/sessions` (default `~/.codex/sessions`).
Only rollouts matching the checkout and session filename qualify. Duplicate sessions and checkout changes
are excluded. Each row uses the latest valid cumulative counts. Input includes cached tokens.
Missing counts show as unavailable. Use `py-usage --host codex --issues` to append exact input and output
totals per issue and input per role. The first user issue reference wins, followed by the most frequent
`pr-flow` issue number. Spawned threads follow their main session. Unlinked agents and unidentified
sessions appear under `?`. Sessions without valid counts are omitted from the sums.
Both hosts accept `--since YYYY-MM-DD` and `--project DIR` to override the transcript directory.
`--json` prints the per-issue totals of either host as one JSON object.

## Windows and macOS

Both are supported. Each command ships as an `sh` script (macOS, Git Bash) and a `.cmd` (PowerShell).

## Updates

Updates arrive when the version in `.claude-plugin/plugin.json` changes. Auto-update is off for third-party
marketplaces until you turn it on in `/plugin` -> Marketplaces.

Run `pr-flow preferences` for separate opt-ins to restore the Claude project directory and automatically delete merged heads. Both setup profiles accept `--restore-directory` for the user-level setting.
