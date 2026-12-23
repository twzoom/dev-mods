"""The hook writes one small line per event and never gets in the host's way."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

PLUGIN = Path(__file__).parents[1]
SCRIPT = PLUGIN / "hooks" / "record.py"
KEYS = {"v", "event", "session", "cwd", "transcript", "time"}


def hook(home: Path, payload: object, host: str = "claude") -> None:
    data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    done = subprocess.run(
        [sys.executable, str(SCRIPT), host],
        input=data,
        env=os.environ | {"HOME": str(home), "USERPROFILE": str(home)},
        capture_output=True,
        check=False,
    )

    assert (done.returncode, done.stdout, done.stderr) == (0, b"", b"")


def sessions(home: Path) -> Path:
    return home / ".dev-mods" / "events" / "sessions"


def lines(home: Path, name: str) -> list[dict[str, object]]:
    text = (sessions(home) / name).read_text(encoding="utf-8")
    return [json.loads(line) for line in text.splitlines()]


def payload(event: str, **extra: object) -> dict[str, object]:
    return {
        "hook_event_name": event,
        "session_id": "abc-123",
        "cwd": "C:/dev/atlas é",
        "transcript_path": "C:/t/abc-123.jsonl",
        **extra,
    }


def test_claude_events_map_to_states(tmp_path: Path) -> None:
    events = ("SessionStart", "UserPromptSubmit", "Notification", "Stop", "SessionEnd")
    for event in events:
        hook(tmp_path, payload(event, notification_type="permission_prompt"))

    written = lines(tmp_path, "claude-abc-123.jsonl")
    states = [line["event"] for line in written]
    assert states == ["started", "working", "waiting", "finished", "ended"]
    for line in written:
        extra = {"notification"} if line["event"] == "waiting" else set()
        assert set(line) == KEYS | extra
        assert line["v"] == 1
        assert line["cwd"] == "C:/dev/atlas é"
        assert line["transcript"] == "C:/t/abc-123.jsonl"
        assert isinstance(line["time"], int)


def test_prompt_text_is_never_written(tmp_path: Path) -> None:
    hook(tmp_path, payload("UserPromptSubmit", prompt="secret words"))
    hook(tmp_path, payload("Notification", message="secret words", title="secret"))
    hook(tmp_path, payload("Stop", last_assistant_message="secret words"))

    text = (sessions(tmp_path) / "claude-abc-123.jsonl").read_text(encoding="utf-8")
    assert "secret" not in text


@pytest.mark.parametrize("kind", ["permission_prompt", "elicitation_dialog"])
def test_waiting_keeps_notification_type(tmp_path: Path, kind: str) -> None:
    hook(tmp_path, payload("Notification", notification_type=kind))

    assert lines(tmp_path, "claude-abc-123.jsonl")[0]["notification"] == kind


def test_ignore_idle_prompt(tmp_path: Path) -> None:
    hook(tmp_path, payload("Stop"))
    hook(tmp_path, payload("Notification", notification_type="idle_prompt"))
    assert [line["event"] for line in lines(tmp_path, "claude-abc-123.jsonl")] == [
        "finished"
    ]


def test_codex_lines_go_to_a_codex_file(tmp_path: Path) -> None:
    hook(tmp_path, payload("Stop"), "codex")

    assert lines(tmp_path, "codex-abc-123.jsonl")[0]["event"] == "finished"


@pytest.mark.parametrize(
    "bad",
    [
        b"{",
        b"\xff",
        b"[]",
        payload("Stop", session_id=None),
        payload("Stop", session_id="../escape"),
        payload("Stop", session_id="x" * 129),
        payload("PreToolUse"),
    ],
)
def test_bad_input_is_ignored(tmp_path: Path, bad: object) -> None:
    hook(tmp_path, bad)

    assert not sessions(tmp_path).exists()


def test_unwritable_folder_is_ignored(tmp_path: Path) -> None:
    (tmp_path / ".dev-mods").write_text("a file, not a folder", encoding="utf-8")

    hook(tmp_path, payload("Stop"))


@pytest.mark.parametrize(
    ("name", "host", "events"),
    [
        (
            "hooks.json",
            "claude",
            {"SessionStart", "UserPromptSubmit", "Notification", "Stop", "SessionEnd"},
        ),
        ("codex.json", "codex", {"SessionStart", "Stop"}),
    ],
)
def test_hook_files(name: str, host: str, events: set[str]) -> None:
    config = json.loads((PLUGIN / "hooks" / name).read_text(encoding="utf-8"))["hooks"]

    asks = config.pop("PermissionRequest", [])
    assert [
        entry["hooks"][0]["command"].endswith('/hooks/ask.py"') for entry in asks
    ] == ([True] if host == "claude" else [])
    assert set(config) == events
    assert SCRIPT.is_file()
    for groups in config.values():
        command = groups[0]["hooks"][0]["command"]
        assert command.endswith(f'"${{CLAUDE_PLUGIN_ROOT}}/hooks/record.py" {host}')
