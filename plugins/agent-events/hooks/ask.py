"""Let the owner answer a background agent's question or permission prompt in the dashboard.

Claude Code runs this beside its own dialog, and whichever answers first counts.
The question is a file under `~/.dev-mods/asks/` that only the owner can read and
that lives as long as this script waits. Anything unexpected ends the script
without output, which leaves the dialog as the only place to answer.
"""

import contextlib
import json
import os
import re
import secrets
import sys
import time
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Iterator

POLL = 0.25
# A waiting hook touches its file all the time, so an old one belongs to a hook that was killed.
STALE = 600
OURS = re.compile(r"[\w-]{1,128}\.[0-9a-f]{16}\.(ask|answer|taken|part)", re.ASCII)
TAIL = 1024 * 1024
LIMIT = 256 * 1024
# Its answer is a plan's approval, which this can't show.
SKIPPED = ("ExitPlanMode",)


def directory() -> Path:
    """Return the folder of the open questions of this user."""
    return Path.home() / ".dev-mods" / "asks"


def write(path: Path, data: object) -> None:
    """Write `path` in one step, readable by the owner only."""
    part = path.with_suffix(".part")
    handle = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(handle, "wb") as stream:
        stream.write(json.dumps(data).encode("utf-8"))
    part.replace(path)


def sweep(folder: Path) -> None:
    """Remove what killed hooks left, as the text must not stay when no dashboard runs."""
    for path in folder.iterdir():
        with contextlib.suppress(OSError):
            if OURS.fullmatch(path.name) and time.time() - path.stat().st_mtime > STALE:
                path.unlink()


def transcript_of(payload: dict[str, object]) -> Path | None:
    """Return the transcript that gets the call: a subagent has its own beside its parent's."""
    parent, agent = payload.get("transcript_path"), payload.get("agent_id")
    if not isinstance(parent, str):
        return None
    if not agent:
        return Path(parent)
    if not isinstance(agent, str) or not re.fullmatch(r"[\w-]{1,128}", agent, re.ASCII):
        return None
    return Path(parent).with_suffix("") / "subagents" / f"agent-{agent}.jsonl"


class Settled:
    """Tell from the transcript that the tool call got its result from elsewhere."""

    def __init__(self, transcript: Path | None, tool: str, given: object) -> None:
        """Remember the call to look for."""
        self.path = transcript
        self.tool = tool
        self.given = given
        self.offset = -1
        self.call: str | None = None

    def lines(self) -> Iterator[dict[str, object]]:
        """Yield the transcript's complete lines since the last look."""
        if not self.path:
            return
        size = self.path.stat().st_size
        first = self.offset < 0
        if first:
            self.offset = max(0, size - TAIL)
        if size <= self.offset:
            return
        with self.path.open("rb") as stream:
            stream.seek(self.offset)
            data = stream.read(size - self.offset)
        data = data[: data.rfind(b"\n") + 1]
        self.offset += len(data)
        for line in data.splitlines():
            # The first look can start inside a line.
            with contextlib.suppress(ValueError):
                found = json.loads(line)
                if isinstance(found, dict):
                    yield found

    def check(self) -> bool:
        """Say whether the newest matching call has a result."""
        done = False
        first = self.offset < 0
        with contextlib.suppress(OSError):
            for line in self.lines():
                message = line.get("message")
                content = message.get("content") if isinstance(message, dict) else None
                for part in content if isinstance(content, list) else []:
                    if not isinstance(part, dict):
                        continue
                    if (
                        part.get("type") == "tool_use"
                        and part.get("name") == self.tool
                        and part.get("input") == self.given
                    ):
                        self.call, done = str(part.get("id")), False
                    elif (
                        part.get("type") == "tool_result"
                        and self.call
                        and part.get("tool_use_id") == self.call
                    ):
                        done = True
        # What is there at the start belongs to an earlier, identical call.
        return done and not first


def decision(tool: str, given: dict[str, object], answer: object) -> object | None:
    """Turn the dashboard's answer into the hook's decision."""
    if not isinstance(answer, dict):
        return None
    if tool == "AskUserQuestion":
        answers = answer.get("answers")
        if not isinstance(answers, dict):
            return None
        return {"behavior": "allow", "updatedInput": given | {"answers": answers}}
    if answer.get("allow") is True:
        return {"behavior": "allow"}
    if answer.get("allow") is False:
        reason = answer.get("reason")
        text = reason if isinstance(reason, str) and reason else "The owner denied it."
        return {"behavior": "deny", "message": text}
    return None


def claim(answer: Path) -> tuple[object] | None:
    """Take the answer if there is one, which tells the dashboard that it arrived."""
    taken = answer.with_suffix(".taken")
    try:
        answer.replace(taken)
    except OSError:
        # Not there yet, or in use for a moment on Windows.
        return None
    try:
        return (json.loads(taken.read_bytes()),)
    finally:
        taken.unlink(missing_ok=True)


def ask(payload: object) -> object | None:
    """Offer the prompt in `payload` to the dashboard and wait for a decision."""
    # Claude Code sets it in background sessions only: the others have a terminal.
    if not os.environ.get("CLAUDE_JOB_DIR") or not isinstance(payload, dict):
        return None
    session, tool = payload.get("session_id"), payload.get("tool_name")
    given = payload.get("tool_input")
    if (
        payload.get("hook_event_name") != "PermissionRequest"
        or not isinstance(session, str)
        or not re.fullmatch(r"[\w-]{1,128}", session, re.ASCII)
        or not isinstance(tool, str)
        or tool in SKIPPED
        or not isinstance(given, dict)
        or len(json.dumps(given)) > LIMIT
    ):
        return None
    name = secrets.token_hex(8)
    folder = directory()
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    question = folder / f"{session}.{name}.ask"
    answer = folder / f"{session}.{name}.answer"
    settled = Settled(transcript_of(payload), tool, given)
    line = {"v": 1, "id": name, "session": session, "tool": tool, "input": given}
    if payload.get("agent_id"):
        line["agent"] = payload["agent_id"]
    sweep(folder)
    try:
        write(question, line | {"time": time.time_ns() // 1_000_000})
        while not settled.check():
            if found := claim(answer):
                return decision(tool, given, found[0])
            # The dashboard shows only a question whose file is fresh, and removes a stale one.
            os.utime(question)
            time.sleep(POLL)
    finally:
        # An answer nobody claimed stays for the dashboard, which then knows it came too late.
        for path in (question, question.with_suffix(".part")):
            with contextlib.suppress(OSError):
                path.unlink(missing_ok=True)
    return None


def main() -> None:
    """Read one hook payload from standard input."""
    with contextlib.suppress(OSError, ValueError, RecursionError):
        found = ask(json.loads(sys.stdin.buffer.read().decode("utf-8")))
        if found:
            output = {"hookEventName": "PermissionRequest", "decision": found}
            sys.stdout.write(json.dumps({"hookSpecificOutput": output}))


if __name__ == "__main__":
    main()
