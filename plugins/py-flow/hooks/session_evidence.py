"""Correlate a Claude verification command with its requesting assistant and effective effort."""

import json
import re
import sys
import time
from pathlib import Path


def main() -> None:
    """Keep no prompt or command text. Ignore Codex and subagent events."""
    event = json.loads(sys.stdin.buffer.read())
    session = event.get("session_id", "")
    if (
        event.get("agent_id")
        or event.get("agent_type")
        or not re.fullmatch("[a-fA-F0-9-]{36}", session)
        or "--verify" not in (event.get("tool_input") or {}).get("command", "")
        or not event.get("tool_use_id")
        or not event.get("transcript_path")
    ):
        return
    data = {
        name: event.get(name)
        for name in (
            "session_id",
            "prompt_id",
            "tool_use_id",
            "transcript_path",
            "effort",
        )
    }
    data["time"] = time.time()
    folder = Path.home() / ".py-flow" / "verification"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / session).write_text(json.dumps(data), encoding="utf-8")


if __name__ == "__main__":
    main()
