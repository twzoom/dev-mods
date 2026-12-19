# gh-status

A Claude Code mod that keeps a pane beside the chat showing the GitHub state of the repo you run it in:
CI runs, open pull requests and open issues, plus local branch state (ahead, behind, uncommitted).

It uses the `gh` CLI, so it needs `gh` installed and logged in (`gh auth login`). It reads the repo from
the working folder and stores no tokens.

## Read-only JSON

Use Node.js 24.12+ with Git and an authenticated GitHub CLI on PATH. Run from this marketplace
checkout and pass the GitHub.com checkout to inspect (defaults to the working directory).

Windows PowerShell

    node .\plugins\gh-status\status.mjs "C:\src\orchard"

macOS

    node ./plugins/gh-status/status.mjs "$HOME/src/orchard"

The command uses `gh repo view` in that checkout, ignoring `GH_REPO`. It writes one JSON object to stdout.
Version 1 includes these fields (see [record types](types/index.d.ts) for all nested fields).

- `version` (1), `repo` (owner/name), `fetchedAt` (Unix milliseconds at refresh start).
- `branch`, upstream commit counts `ahead` and `behind`, and changed path count `dirty`.
- `runs` (latest 8) with workflow, branch, state, and workflow timing timestamps, and `prs` (up to 30 open) with checks and merge details.
- `issues` (all open) adds `inWork` and `notes` to each Issue. Filter on `inWork` for the pane's In work
  list. In progress and In review statuses take precedence over PR and branch signals. Session-only
  starts are unavailable outside Claude.
- `errors` is empty on success (exit 0). Exit 1 lists failed sections by name. Treat their empty
  strings, zeroes or empty arrays as unavailable. A `branch` failure covers all local counts.
  Missing `branches` or `prs` can affect work signals. A `repo` failure stops collection.
  A fatal `snapshot` error returns only version and errors. Diagnostics and authentication data
  are omitted. Repository content such as issue titles may still be private.

Run the offline fixtures with `node --test plugins/gh-status/status.test.mjs`.

## Codex usage

Run `/statusline` in Codex CLI to choose [native usage indicators](codex/README.md#native-codex-cli-status-line).
Status display needs no session files. Starting work requires evidence from the new coding session.


## Codex in Windows Terminal

From a GitHub.com checkout, run `node plugins/gh-status/terminal/status.mjs --watch` in a separate pane.
Use an absolute script path for other repositories. This requires Node 24+, uv with Python 3.14+, Git and
an authenticated GitHub CLI. Add `--sample` to try the controls offline. Omit `--watch` for a single snapshot.

Click Work or Resume for a coding preview. Plan copies a prompt in an unbound pane. Click Link to open GitHub. Press `/` to search, Enter to
refresh, or `q` to quit. Scroll with the wheel or arrow keys. The view refreshes every minute and every
15 seconds during CI. A failed refresh keeps the last successful rows.

Click **Merge** to review warnings, then confirm a squash merge and branch deletion or press Esc
to cancel. This runs GitHub CLI directly, even in copy mode. Blocked PRs and stale snapshots
have no Merge button. GitHub rejects the merge if the PR head changed since refresh.

For automatic startup, use a trusted, stable copy of the plugin. Add the following group to the
`hooks.SessionStart` array in your user `~/.codex/hooks.json`, adjusting the absolute path.

```json
{
  "matcher": "^(startup|resume|clear)$",
  "hooks": [{
    "type": "command",
    "command": "node \"C:/path/to/gh-status/terminal/start.mjs\"",
    "timeout": 10
  }]
}
```

Review the command in Codex with `/hooks` and trust it before restarting. The hook looks for
`WT_SESSION` and a GitHub.com origin, splits the active Windows Terminal tab and returns focus left.
Keep the target tab active during startup. Set `GH_STATUS_DISABLE=1` to skip startup. Close the pane
when switching threads manually. After `/clear`, the hook reconnects the pane to the new chat
in the same terminal and directory when Codex emits the event.

For an immediate pane before the first message, install the plugin at
`~/.codex/gh-status`, keep the hook above and add this line to your PowerShell `$PROFILE`.

    . "$HOME/.codex/gh-status/terminal/codex.ps1"

Open a new PowerShell tab and run `codex`, `codex resume` or `codex fork`. The wrapper opens
the pane in copy mode and the hook connects it to the chat once Codex supplies a thread ID.
Calling `codex.exe` directly bypasses the wrapper.

Automatic panes close when their Codex invocation exits, including during resume or fork selection.
Idle prompts and completed turns keep the pane running. Press `q` to close just the pane.
Separate sessions in the same checkout and standalone `--watch` panes run independently.
Update the wrapper and terminal scripts together and open a new PowerShell tab.

For hook-only startup the hook must be able to trace its parent processes to the Codex CLI.
If a shared server runs the hook without a CLI ancestor, automatic startup is skipped.
Use `codex.exe --no-daemon` for a local hook or use the wrapper for an immediate preview.

**In a bound pane, clicking Plan submits directly** to the named Codex thread through
`codex app-server proxy`. This requires a local shared Codex server. The dashboard checks the project
directory and idle status first. If sending fails, check chat history before using Copy prompt.
The keyboard equivalents are `w 42`, `r 42` and `p 42` followed by Enter.

Run `node --test plugins/gh-status/terminal/terminal.test.mjs` to check startup and routing offline.
On Windows, run `powershell.exe -NoProfile -File plugins/gh-status/terminal/lifetime.test.ps1`
to check shutdown with hidden sample panes and simulated CLI launches.

## Codex desktop prototype

The [GitHub conversation panel](codex/README.md) runs separately as a local MCP App. Start with its sample mode.

## Install

Needs Claude Code 2.1.333 or later.

    /plugin marketplace add twzoom/dev-mods
    /plugin install gh-status@claude-mods

Open it with `/gh-status`; it also opens at session start.

## Actions

- **Work** and **Resume** preview the resolved coding settings and open a separate terminal when confirmed.
- **Plan** (magenta, beside Work or Resume) submits the plan prompt: a plan of the issue, without starting the work.
  It leaves the issue where it is.
- **Merge** on a PR asks for confirmation, then runs `gh pr merge --squash --delete-branch`.
  Blocked PRs have no Merge button; waiting ones show a warning in the confirmation.
- **Link** (blue, on issue and PR rows) opens the item in the browser; a CI run opens from its status mark.
  Section headers collapse.
- **Sort** in Issues, In work and Pull requests: click Lowest number to switch to Most recent (GitHub update time); click again to switch back. Each choice lasts for the panel session.
- **Search** box under Issues: type a query and press Enter to search all open issues with GitHub's search syntax (`milestone:v1 label:bug`), up to GitHub's 1000 matches; Clear returns to the whole list.

## Launching work

Use py-flow 0.24+ and an installed Claude or Codex CLI on PATH. Open the pane in a trusted project.
Issues and In work show the coding tier and planning expectation. A question mark means planning
hasn't been assessed. An existing worktree or approved plan takes precedence on resume.

1. Click Work or Resume. The pane reads the current issue. Review the proposed model and effort.
2. Choose Launch, or choose Once for a different configured pair on just this invocation. If the label
   is missing, old or conflicting, choose once or leave one current model label on GitHub and retry.
   Changed requirements need Reassess first. Wait for the assessment, then click again.
3. Check the new interactive terminal for verification. It opens in the main checkout with the issue,
   action and existing plan or worktree context. The original chat stays unchanged. A pending window
   does not confirm a start. If the model is unavailable, recording is disabled or settings cannot be
   verified, correct the problem and preview again. No prompt is sent to the old session as a fallback.

Windows opens a new console. macOS uses Terminal and may need Automation permission. The Codex
desktop panel launches the local Codex CLI. The sample buttons still run harmless routing tests.
See [py-flow](../py-flow/README.md#coding-labels-and-migration) for setup, migration and manual entry.

## Rows

CI shows the latest eight runs by default, with start age and execution duration on a separate line.
Active durations advance during refreshes, completed durations use the completion time, and queued or missing timing is labeled explicitly.

Issues and pull requests take two lines. The first has the **Work**, **Resume** or **Merge** button (blocked PRs have none), then **Plan** on issues,
**Link** (on PRs followed by the checks mark), then the number and title; `◀` marks the PR of the current branch. The second has the merge status (PRs),
the `merge:*` label and the other labels, then for issues the milestone, the status and assignees (in work only), PR or
branch and planning details.
An issue with none of these takes one line.

## Merge status

Each PR shows one of:

- **ready to merge**
- **waiting**: checks are running, or GitHub has not worked out mergeability yet.
- **blocked**: draft, conflicts, failing checks, changes requested, behind the base branch, or held by
  branch protection (such as a required review). The reasons are listed.

## Issues in work

Where the repository has GitHub issue statuses, the status alone decides: the **In work** section lists the open
issues that are **In progress** or **In review**, and a status change moves an issue on the next refresh.

Where it has none, **In work** lists the open issues that have any of these:

- an open PR that closes them, mentions `#n` in its title, or has a branch named for them
- a local or remote branch named for them (`42-fix`, `feature/42_fix`, `issue-42`)

An assignee alone does not put an issue in work. All other open issues are listed under **Issues**; a PR or branch is noted on their row. Search results show every match.

The pane draws at most 500 issue rows, In work first, and says how many are left out: Claude Code refuses a larger
pane.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `workPrompt` | `Work GitHub issue #{number}: {url}` | Placeholders: `{number} {title} {url} {repo}`; `{title}` sends the issue author's text as your own words |
| `resumePrompt` | `Resume GitHub issue #{number}: {url}` | Same placeholders |
| `planPrompt` | `Plan GitHub issue #{number}: {url}. Write the plan only; don't start the work.` | Same placeholders |
| `ciRuns` | 8 | How many CI runs to list |
| `refreshSeconds` | 60 | Refresh interval; 15 s while CI is running |
| `mergeMethod` | squash | squash, merge or rebase |
| `deleteBranch` | true | Pass `--delete-branch` |

Claude Code hands the mod only the options set at user level. To give one project its own prompts, set them in
that project's `.claude/settings.local.json`; they win over the user-level ones, read at each press:

```json
{
  "pluginConfigs": {
    "gh-status@claude-mods": {
      "options": { "workPrompt": "/py-flow:issue-work #{number}", "planPrompt": "/py-flow:issue-plan #{number}" }
    }
  }
}
```

Only `workPrompt`, `resumePrompt` and `planPrompt` are read there. A committed `.claude/settings.json` is ignored:
whoever wrote the repository would choose what a press sends as your own words.

Work and Resume prompts are additional context after verification. A `workPrompt` or `resumePrompt` set in
`.claude/settings.local.json` names the workflow to follow in place of py-flow's `issue-work`; the model check still
runs. In a repository that turns py-flow off (`"py-flow@claude-mods": false`), the new session still gets the chosen
model and effort, but its first prompt is yours alone, with no skill and no model check; the question says so. Both
need py-flow 0.24.2 installed.

A Plan prompt starting with `/` runs as that command. A `/plugin:skill` prompt whose plugin isn't enabled in the session
(the session doesn't list the command and `enabledPlugins` doesn't turn the plugin on) is not sent: the pane says why.

The pane also refreshes after Bash calls that run `git push`, `gh` or `pr-flow`.

## Develop

From the repo root:

    claude plugin validate plugins/gh-status
    claude plugin test plugins/gh-status
    claude --plugin-dir plugins/gh-status

On a failed PR, Work resumes the matching open issue. Ambiguous matches show the failing checks without a button.

### Merged issues

The Claude pane, Codex panel and watched terminal use uv and an installed py-flow 0.20.1+ to run
pr-flow cleanup from the main checkout for a matching merged issue branch. Put the installed bin
directory on PATH or use the standard claude-mods plugin cache. Cleanup removes the worktree,
branch and plans and can fast-forward a clean main. Each PR head is claimed once in the Git common
directory. Fix a reported skip and run pr-flow cleanup N manually to retry. Samples, one-shot
terminal output and the JSON report do not run cleanup.
