# gh-status

Read the [repository rules](../../AGENTS.md) and [usage guide](README.md). Paths below are relative to
`plugins/gh-status/`. Run commands from the repository root.

## Shared logic

Keep GitHub and Git argument builders, parsers, snapshot fetching and action eligibility in `hooks/gh.ts`.
Keep it free of host imports. Pass commands to the runner as argument arrays so they work on Windows.
Handle non-array `gh` output and preserve the last good snapshot on refresh errors.
Update snapshot types in `types/index.d.ts` and cover shared behavior in `hooks/gh.test.ts`.

## Integrations

- `status.mjs` exposes a read-only JSON report. Test it with `status.test.mjs`.
- `hooks/register.tsx` connects the Claude Code pane and actions to the shared logic.
  Read [CLAUDE.md](CLAUDE.md) for lifecycle, settings and test details.
- `codex/server.mjs` serves the [Codex integration](codex/README.md) over stdio.
  `codex/panel.html` renders the panel and `codex/usage.mjs` reads usage data.
- `terminal/start.mjs` launches the terminal integration. `terminal/pane.mjs` displays status from
  `terminal/status.mjs` and `terminal/send.mjs` routes input.

## Checks

Run the offline tests with Node.js 24.12+ and no npm install.

    node --test plugins/gh-status/status.test.mjs
    node --test plugins/gh-status/codex/*.test.mjs
    node --test plugins/gh-status/terminal/terminal.test.mjs

For changes to shared logic, also run the [Claude Code checks](CLAUDE.md#develop).
Keep `node_modules/` out of Git. For behavior changes, bump `version` in `.claude-plugin/plugin.json`
in each affected commit (patch for fixes, minor for features). Plugin updates depend on this field.
