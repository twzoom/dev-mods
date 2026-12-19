# agent-events

Read the [repository instructions](../../AGENTS.md). `hooks/hooks.json` is Claude Code's, `hooks/codex.json` is Codex's.

The hook runs inside both hosts, so it prints nothing, always exits 0 and never records prompt or message text.
The dashboard reads the lines (`dashboard/server/sessions.ts`); change the format and its reader together.
Keep the two `plugin.json` versions equal.

## Checks

    uv run pytest plugins/agent-events/tests plugins/py-flow/tests/test_plugin_files.py
