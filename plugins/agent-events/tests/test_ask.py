"""The hook offers a background agent's prompt to the dashboard and hands back its answer."""

import json
import os
import subprocess
import sys
import time
from collections.abc import Callable, Iterator, Mapping
from pathlib import Path

import pytest

PLUGIN = Path(__file__).parents[1]
SCRIPT = PLUGIN / "hooks" / "ask.py"
QUESTIONS = {
    "questions": [
        {
            "question": "Which color é?",
            "header": "Color",
            "options": [{"label": "Red", "description": "Warm"}],
            "multiSelect": False,
        }
    ]
}
COMMAND = {"command": "rm -r build", "description": "Clean"}
type Start = Callable[..., subprocess.Popen[bytes]]


def payload(tool: str = "Bash", given: object = COMMAND, **extra: object) -> object:
    return {
        "hook_event_name": "PermissionRequest",
        "session_id": "abc-123",
        "tool_name": tool,
        "tool_input": given,
        **extra,
    }


@pytest.fixture
def start(tmp_path: Path) -> Iterator[Start]:
    running: list[subprocess.Popen[bytes]] = []

    def run(data: object, *, background: bool = True) -> subprocess.Popen[bytes]:
        env = os.environ | {"HOME": str(tmp_path), "USERPROFILE": str(tmp_path)}
        env.pop("CLAUDE_JOB_DIR", None)
        if background:
            env["CLAUDE_JOB_DIR"] = str(tmp_path / "job")
        done = subprocess.Popen(
            [sys.executable, str(SCRIPT)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        running.append(done)
        assert done.stdin
        done.stdin.write(json.dumps(data).encode())
        done.stdin.close()
        done.stdin = None
        return done

    yield run
    for process in running:
        process.kill()
        process.communicate()


def question(home: Path) -> Path:
    """Wait for the file that shows the question."""
    end = time.monotonic() + 20
    while time.monotonic() < end:
        if found := list((home / ".dev-mods" / "asks").glob("*.ask")):
            return found[0]
        time.sleep(0.02)
    pytest.fail("no question was written")


def answer(path: Path, data: object) -> None:
    path.with_suffix(".answer").write_text(json.dumps(data), encoding="utf-8")


def result(process: subprocess.Popen[bytes]) -> object | None:
    out, err = process.communicate(timeout=20)
    assert (process.returncode, err) == (0, b"")
    if not out:
        return None
    output = json.loads(out)["hookSpecificOutput"]
    assert output["hookEventName"] == "PermissionRequest"
    return output["decision"]


def test_question_is_answered(tmp_path: Path, start: Start) -> None:
    process = start(payload("AskUserQuestion", QUESTIONS))
    path = question(tmp_path)

    line = json.loads(path.read_text(encoding="utf-8"))
    assert path.name == f"abc-123.{line['id']}.ask"
    assert (line["v"], line["session"]) == (1, "abc-123")
    assert (line["tool"], line["input"]) == ("AskUserQuestion", QUESTIONS)
    if os.name == "posix":
        assert path.stat().st_mode & 0o077 == 0

    answer(path, {"answers": {"Which color é?": "Red"}})
    assert result(process) == {
        "behavior": "allow",
        "updatedInput": QUESTIONS | {"answers": {"Which color é?": "Red"}},
    }
    assert list(path.parent.iterdir()) == []


@pytest.mark.parametrize(
    ("given", "expected"),
    [
        ({"allow": True}, {"behavior": "allow"}),
        ({"allow": False}, {"behavior": "deny", "message": "The owner denied it."}),
        ({"allow": False, "reason": "No"}, {"behavior": "deny", "message": "No"}),
        ({"allow": "yes"}, None),
        ([], None),
    ],
)
def test_permission_is_decided(
    tmp_path: Path, start: Start, given: object, expected: object
) -> None:
    process = start(payload())
    path = question(tmp_path)
    answer(path, given)

    assert result(process) == expected
    assert list(path.parent.iterdir()) == []


def test_ends_when_the_terminal_answered(tmp_path: Path, start: Start) -> None:
    transcript = tmp_path / "t.jsonl"

    def add(part: Mapping[str, object]) -> None:
        with transcript.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps({"message": {"content": [part]}}) + "\n")

    call = {"type": "tool_use", "name": "Bash", "input": COMMAND}
    # The same command ran before, which says nothing of this call.
    add(call | {"id": "one"})
    add({"type": "tool_result", "tool_use_id": "one"})
    process = start(payload(transcript_path=str(transcript)))
    path = question(tmp_path)
    with pytest.raises(subprocess.TimeoutExpired):
        process.wait(timeout=1)
    add(call | {"id": "two"})
    with pytest.raises(subprocess.TimeoutExpired):
        process.wait(timeout=1)

    add({"type": "tool_result", "tool_use_id": "two"})
    assert result(process) is None
    assert list(path.parent.iterdir()) == []


def test_follows_the_transcript_of_a_subagent(tmp_path: Path, start: Start) -> None:
    parent = tmp_path / "t.jsonl"
    parent.write_text("", encoding="utf-8")
    own = tmp_path / "t" / "subagents" / "agent-a1.jsonl"
    own.parent.mkdir(parents=True)
    call = {"type": "tool_use", "id": "one", "name": "Bash", "input": COMMAND}
    own.write_text(
        json.dumps({"message": {"content": [call]}}) + "\n", encoding="utf-8"
    )
    process = start(payload(transcript_path=str(parent), agent_id="a1"))
    path = question(tmp_path)
    assert json.loads(path.read_text(encoding="utf-8"))["agent"] == "a1"
    with pytest.raises(subprocess.TimeoutExpired):
        process.wait(timeout=1)

    done = {"type": "tool_result", "tool_use_id": "one"}
    with own.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({"message": {"content": [done]}}) + "\n")
    assert result(process) is None


def test_removes_what_a_killed_hook_left(tmp_path: Path, start: Start) -> None:
    folder = tmp_path / ".dev-mods" / "asks"
    folder.mkdir(parents=True)
    old, fresh, other = (
        folder / name
        for name in (f"x.{'a' * 16}.ask", f"x.{'b' * 16}.ask", "notes.txt")
    )
    for path in (old, fresh, other):
        path.write_text("{}", encoding="utf-8")
    for path in (old, other):
        os.utime(path, (time.time() - 3600,) * 2)
    process = start(payload())
    while len(list(folder.glob("abc-123.*.ask"))) == 0:
        time.sleep(0.02)

    assert (old.exists(), fresh.exists(), other.exists()) == (False, True, True)
    answer(next(folder.glob("abc-123.*.ask")), {"allow": True})
    assert result(process) == {"behavior": "allow"}


def test_ends_when_its_file_is_removed(tmp_path: Path, start: Start) -> None:
    process = start(payload())
    question(tmp_path).unlink()

    assert result(process) is None


@pytest.mark.parametrize(
    ("data", "background"),
    [
        (payload(), False),
        (payload("ExitPlanMode"), True),
        (payload(session_id="../escape"), True),
        (payload(hook_event_name="PreToolUse"), True),
        (payload(given="text"), True),
        (payload(given={"content": "x" * 300_000}), True),
        ([], True),
    ],
)
def test_other_prompts_stay_in_the_terminal(
    tmp_path: Path, start: Start, data: object, *, background: bool
) -> None:
    assert result(start(data, background=background)) is None
    assert not (tmp_path / ".dev-mods").exists()
