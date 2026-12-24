# agent-events

Read the [repository instructions](../../AGENTS.md). `hooks/hooks.json` is Claude Code's, `hooks/codex.json` is Codex's.

`record.py` runs inside both hosts, so it prints nothing, always exits 0 and never records prompt or message text, nor the
description or command of a background task. A field the host left out stays out of the line: without `tasks` nobody knows
what still runs, while `[]` says that nothing does. So one task without a usable ID leaves out all of them.
The dashboard reads the lines (`dashboard/server/sessions.ts`); change the format and its reader together.

`ask.py` runs on Claude's `PermissionRequest`, also for `AskUserQuestion`, in background sessions only (`CLAUDE_JOB_DIR`).
Claude Code shows its own dialog meanwhile and takes the first answer, but does not end a hook that lost: the script looks
for the tool's result in the transcript, which for a subagent is its own (`<session>/subagents/agent-<agent_id>.jsonl`).

It offers the prompt as `~/.dev-mods/asks/<session>.<id>.ask`, touches that file while it waits, takes `<session>.<id>.answer`
from the dashboard (`dashboard/server/asks.ts`; change both together) and removes both. An answer it never took stays for the
dashboard, which withdraws it. A killed hook leaves its file, which the next one removes. These files hold what the agent asks,
so keep them readable by the owner only and never log them. Without an answer it prints nothing.
Keep the two `plugin.json` versions equal.

## Checks

    uv run pytest plugins/agent-events/tests plugins/py-flow/tests/test_plugin_files.py
