# gh-status

A Claude Code mod that keeps a pane beside the chat showing the GitHub state of the repo you run it in:
CI runs, open pull requests and open issues, plus local branch state (ahead, behind, uncommitted).

It uses the `gh` CLI, so it needs `gh` installed and logged in (`gh auth login`). It reads the repo from
the working folder and stores no tokens.

## Install

    /plugin install gh-status --marketplace <owner>/claude-gh-status

Open it with `/gh-status`; it also opens at session start.

## Actions

- **Work** on an issue submits a prompt to the current session (template below).
- **Merge** on a PR asks for confirmation, then runs `gh pr merge --squash --delete-branch`.
  Drafts, failing or running checks and conflicts show a warning in the confirmation.
- **Link** opens the issue, PR or CI run in the browser. Section headers collapse.
- **Search** box under Issues: type a query and press Enter to search all open issues with GitHub's search syntax (`milestone:v1 label:bug`); Clear returns to the latest 30.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `workPrompt` | `Work GitHub issue #{number} ({title}): {url}` | Placeholders: `{number} {title} {url} {repo}` |
| `ciRuns` | 8 | How many CI runs to list |
| `refreshSeconds` | 60 | Refresh interval; 15 s while CI is running |
| `mergeMethod` | squash | squash, merge or rebase |
| `deleteBranch` | true | Pass `--delete-branch` |

The pane also refreshes after Bash calls that run `git push`, `gh` or `pr_flow`.

## Develop

    claude plugin validate .
    claude plugin test .
    claude --plugin-dir .
