# GitHub beside a Codex thread

This prototype uses a local stdio server and the [thread entrypoint and active message extensions](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md).
It runs separately from the Claude mod. Use Node 24 or newer with native TypeScript support. No npm install or hooks are required.

## Native Codex CLI status line

In the Codex terminal, run `/statusline`. Choose the model, context used, five-hour limit,
weekly limit, project root and Git branch. Save the selection. Alternatively, set
[`status_line`](https://developers.openai.com/codex/config-reference/) under the existing
`[tui]` section of `~/.codex/config.toml` (create the section once if missing) and restart Codex.

```toml
[tui]
status_line = ["model", "context-used", "five-hour-limit", "weekly-limit", "project-root", "git-branch"]
```

The [CLI items](https://github.com/openai/codex/blob/main/codex-rs/tui/src/bottom_pane/status_line_setup.rs)
show context **used** and primary and secondary limits **remaining** when available.
Run `/status` for reset details. This configuration does not add custom bars, a ticking
countdown or a clean/dirty indicator. It works independently of the desktop tab and leaves
the Claude status line alone.

## Live usage

The desktop GitHub tab uses the [thread ID Codex adds to MCP tool calls](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/request_processors/mcp_processor.rs).
The Windows Terminal pane uses its SessionStart binding. Both require a local Codex rollout
under `$CODEX_HOME/sessions` (default `~/.codex/sessions`). The reader uses the UUIDv7 creation
date in local time, checks the exact thread ID and checkout in the file header and reads
new records on refresh. A missing binding, unsupported format or mismatched checkout hides
usage. A standalone copy-mode pane has no thread binding.

Bars show **used** capacity. For example, 42% used corresponds to 58% remaining.
Context is an estimate from the last turn's token count divided by its reported context
window. Limits reflect the account at the last Codex token event in this chat. After an
account change or activity elsewhere, wait for a new reading. The reader never opens
credential files or borrows readings from another thread. A separate
[app-server](https://developers.openai.com/codex/app-server/) account/rateLimits/read
request would report that server's account without establishing the tab's identity.

The tab polls every 30 seconds and the terminal checks every 15 seconds. Countdown timers
run locally without chat prompts. Expired windows disappear. Readings at least 65 seconds
old show a stale label even if polling succeeds. The desktop header scrolls in short windows.
Only `--sample` uses simulated data.

## Try a sample first

1. In a disposable, trusted project, add this to `.codex/config.toml`. Replace the script path with the absolute path in a trusted copy of this plugin. Forward slashes work on Windows.

   ```toml
   [mcp_servers.github_panel]
   command = "node"
   args = ["C:/path/to/plugins/gh-status/codex/server.mjs", "--sample"]
   ```

2. Start a fresh desktop chat in that project. Check that the server connects. Open the thread side panel's add-tab menu and choose **GitHub**. To reopen after closing the tab, use the same menu. The app cannot force the panel open or pin its width.
3. Keep chatting and check that the tab stays visible. Switch to a different project chat and back. Check that the sample tab stays with its original thread. If GitHub is missing, check the server configuration and desktop support for local MCP App thread entrypoints. Report the client version and stop before using live data.
4. In the sample tab, enable sending to the current chat. Click **Work**, **Plan**, then **Resume**, waiting for each reply. Expect one user message per click in that thread only and replies of `Work example/orchard#42`, `Plan example/orchard#42`, and `Resume example/orchard#39`. Verify no tools, edits or status changes. These are echo tests. Without text message support, check that each button offers a selectable prompt instead.
5. Close and reopen the tab. Verify sending starts unchecked. Check layout, routing and reopening on the target desktop version before merging. Protocol tests alone cannot establish these behaviors.

## Live status

Install git and GitHub CLI and sign in with `gh auth login`. In the **target project's** local configuration replace the sample arguments with the absolute plugin script path, absolute checkout directory and exact GitHub.com repository name.

```toml
args = ["C:/path/to/plugins/gh-status/codex/server.mjs", "C:/path/to/orchard", "example/orchard"]
```

Keep local paths out of version control. Start a fresh chat. The server checks the repository reported by `gh repo view` against the configured name. It reads the configured checkout even if another chat is active. Verify the displayed repository and branch against the chat before checking the send box. The host targets the active thread and does not verify the destination project for chat messages. Leave the box unchecked for copy only.

The panel checks every 30 seconds while open. A failed refresh keeps the last successful data and clears send confirmation. It lists eight recent runs, up to 30 open PRs and open issues. Resume uses the Claude mod's issue status, branch and PR detection. Prompts use fixed instructions and issue numbers. Plan requests no implementation, file edits or status changes. On a disposable live issue verify that Plan produces only a plan and leaves the checkout and issue unchanged. Check chat history before pasting after a failed send. The panel never retries a message.

Run `node --test plugins/gh-status/codex/*.test.mjs` at the repository root to exercise the stdio server and simulated host.
