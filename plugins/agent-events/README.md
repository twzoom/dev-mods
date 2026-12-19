# agent-events

A hook for Claude Code and Codex that records session events for the [dashboard](../../dashboard/AGENTS.md).

Each event adds one JSON line to `~/.dev-mods/events/sessions/<host>-<session id>.jsonl`:

    {"v": 1, "event": "waiting", "session": "…", "cwd": "…", "transcript": "…", "time": 0, "notification": "permission_prompt"}

`event` is `started`, `working`, `waiting`, `finished` or `ended`; `time` is in milliseconds since 1970;
`notification` is present only on `waiting`. No prompt or message text is read or stored.

Codex offers only the SessionStart and Stop hooks, so its sessions never show as waiting.

Install with `just update` from the repository, or `/plugin install agent-events@claude-mods`.
