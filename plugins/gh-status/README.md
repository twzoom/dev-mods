# gh-status

A Claude Code mod that keeps a pane beside the chat showing the GitHub state of the repo you run it in:
CI runs, open pull requests and open issues, plus local branch state (ahead, behind, uncommitted).

It uses the `gh` CLI, so it needs `gh` installed and logged in (`gh auth login`). It reads the repo from
the working folder and stores no tokens.

## Install

    /plugin marketplace add twzoom/claude-mods
    /plugin install gh-status@claude-mods

Open it with `/gh-status`; it also opens at session start.

## Actions

- **Work** on an issue submits a prompt to the current session (template below).
- **Merge** on a PR asks for confirmation, then runs `gh pr merge --squash --delete-branch`.
  Blocked PRs have no Merge button; waiting ones show a warning in the confirmation.
- **Link** (blue, on issue and PR rows) opens the item in the browser; a CI run opens from its status mark.
  Section headers collapse.
- **Search** box under Issues: type a query and press Enter to search all open issues with GitHub's search syntax (`milestone:v1 label:bug`); Clear returns to the latest 30.

## Rows

Issues and pull requests take two lines. The first has the **Work** or **Merge** button (blocked PRs have none),
**Link** (on PRs followed by the checks mark), then the number and title; `◀` marks the PR of the current branch. The second has the merge status (PRs),
the `merge:*` label and the other labels, then for issues the milestone, assignees, PR or branch and "started here".
An issue with none of these takes one line.

## Merge status

Each PR shows one of:

- **ready to merge**
- **waiting**: checks are running, or GitHub has not worked out mergeability yet.
- **blocked**: draft, conflicts, failing checks, changes requested, behind the base branch, or held by
  branch protection (such as a required review). The reasons are listed.

## Issues in work

The **In work** section lists open issues (out of the latest 100) that have any of these:

- an open PR that closes them, mentions `#n` in its title, or has a branch named for them
- a local or remote branch named for them (`42-fix`, `feature/42_fix`, `issue-42`)
- an assignee
- a **Work** press in the current session

They are left out of the Issues list below, except in search results.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `workPrompt` | `Work GitHub issue #{number} ({title}): {url}` | Placeholders: `{number} {title} {url} {repo}` |
| `ciRuns` | 8 | How many CI runs to list |
| `refreshSeconds` | 60 | Refresh interval; 15 s while CI is running |
| `mergeMethod` | squash | squash, merge or rebase |
| `deleteBranch` | true | Pass `--delete-branch` |

The pane also refreshes after Bash calls that run `git push`, `gh` or `pr-flow`.

## Develop

From the repo root:

    claude plugin validate plugins/gh-status
    claude plugin test plugins/gh-status
    claude --plugin-dir plugins/gh-status
