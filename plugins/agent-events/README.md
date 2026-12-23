# agent-events

A hook for Claude Code and Codex that records session events for the [dashboard](../../dashboard/AGENTS.md).

Each event adds one JSON line to `~/.dev-mods/events/sessions/<host>-<session id>.jsonl`:

    {"v": 1, "event": "waiting", "session": "…", "cwd": "…", "transcript": "…", "time": 0, "notification": "permission_prompt"}

`event` is `started`, `working`, `waiting`, `finished` or `ended`; `time` is in milliseconds since 1970;
`notification` is present only on `waiting`. No prompt or message text goes into these files.

A second hook lets the dashboard answer the questions and permission prompts of Claude's background agents. While one is
open, its text is in a file under `~/.dev-mods/asks/` that only you can read; it is removed once answered. The prompt also
stays open in the agent's own terminal, and the first answer counts.

Codex offers only the SessionStart and Stop hooks, so its sessions never show as waiting.

Install with `just update` from the repository, or `/plugin install agent-events@claude-mods`.
