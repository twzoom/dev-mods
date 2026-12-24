"""Append one line per agent session event for the dashboard.

A hook must never block or talk to its host: this script prints nothing and
always exits 0. It never reads the prompt or message out of the payload.
"""

import contextlib
import json
import re
import sys
import time
from pathlib import Path

EVENTS = {
    "SessionStart": "started",
    "UserPromptSubmit": "working",
    "Notification": "waiting",
    "Stop": "finished",
    "SessionEnd": "ended",
}
HOSTS = ("claude", "codex")
SOURCES = ("startup", "resume", "clear", "compact")
MOST_TASKS = 50


def directory() -> Path:
    """Return the session event directory for this user."""
    return Path.home() / ".dev-mods" / "events" / "sessions"


def text(value: object) -> str | None:
    """Keep a string value and drop anything else."""
    return value if isinstance(value, str) else None


def matching(pattern: str, value: object) -> str | None:
    """Keep a string that fits the pattern as a whole."""
    found = text(value)
    return found if found and re.fullmatch(pattern, found, re.ASCII) else None


def running(payload: dict[str, object]) -> dict[str, object]:
    """Return what still runs after a turn, as IDs and kinds without any text.

    A field the host left out stays out: that means "not told", not "nothing".
    """
    found: dict[str, object] = {}
    tasks = payload.get("background_tasks")
    if isinstance(tasks, list):
        known = [
            {"id": task_id, "type": matching(r"[\w -]{1,40}", task.get("type"))}
            for task in tasks
            if isinstance(task, dict)
            and (task_id := matching(r"[\w-]{1,128}", task.get("id")))
        ]
        # Leaving one out would say that it does not run.
        if len(known) == len(tasks):
            found["tasks"] = known[:MOST_TASKS]
    crons = payload.get("session_crons")
    if isinstance(crons, list):
        found["crons"] = len(crons)
    return found


def record(host: str, payload: object) -> None:
    """Append the event in `payload` to its session's file."""
    if host not in HOSTS or not isinstance(payload, dict):
        return
    event = EVENTS.get(str(payload.get("hook_event_name")))
    if event == "waiting" and payload.get("notification_type") == "idle_prompt":
        return
    session = matching(r"[\w-]{1,128}", payload.get("session_id"))
    if not event or not session:
        return
    line = {
        "v": 1,
        "event": event,
        "session": session,
        "cwd": text(payload.get("cwd")),
        "transcript": text(payload.get("transcript_path")),
        "time": time.time_ns() // 1_000_000,
    }
    if event == "waiting":
        line["notification"] = text(payload.get("notification_type"))
    if event == "finished":
        line |= running(payload)
    if event == "started" and payload.get("source") in SOURCES:
        line["source"] = payload["source"]
    folder = directory()
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / f"{host}-{session}.jsonl").open("ab") as stream:
        stream.write((json.dumps(line) + "\n").encode("utf-8"))


def main() -> None:
    """Read one hook payload from standard input."""
    with contextlib.suppress(IndexError, OSError, ValueError, RecursionError):
        record(sys.argv[1], json.loads(sys.stdin.buffer.read().decode("utf-8")))


if __name__ == "__main__":
    main()
