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


TASKS = [
    {
        "id": "b1",
        "type": "shell",
        "status": "running",
        "description": "secret build",
        "command": "make secret",
    },
    {
        "id": "a1",
        "type": "subagent",
        "status": "running",
        "description": "secret review",
        "agent_type": "secret:reviewer",
    },
]
CRONS = [{"id": "c1", "schedule": "* * * * *", "recurring": True, "prompt": "secret"}]


def test_finished_lists_running_tasks(tmp_path: Path) -> None:
    hook(tmp_path, payload("Stop", background_tasks=TASKS, session_crons=CRONS))
    hook(tmp_path, payload("Stop", background_tasks=[], session_crons=[]))

    busy, quiet = lines(tmp_path, "claude-abc-123.jsonl")
    assert busy["tasks"] == [
        {"id": "b1", "type": "shell"},
        {"id": "a1", "type": "subagent"},
    ]
    assert busy["crons"] == 1
    assert (quiet["tasks"], quiet["crons"]) == ([], 0)


def test_task_text_is_never_written(tmp_path: Path) -> None:
    hook(tmp_path, payload("Stop", background_tasks=TASKS, session_crons=CRONS))

    text = (sessions(tmp_path) / "claude-abc-123.jsonl").read_text(encoding="utf-8")
    assert "secret" not in text


@pytest.mark.parametrize("tasks", [None, "x", {"id": "b1"}])
def test_missing_tasks_are_left_out(tmp_path: Path, tasks: object) -> None:
    hook(tmp_path, payload("Stop", background_tasks=tasks))
    hook(tmp_path, payload("UserPromptSubmit", background_tasks=TASKS))

    for line in lines(tmp_path, "claude-abc-123.jsonl"):
        assert set(line) == KEYS


def test_odd_tasks_do_not_lose_the_line(tmp_path: Path) -> None:
    odd = [{"id": "../x", "type": "shell"}, {"id": "b1", "type": "shell"}]
    fine = [{"id": "b1", "type": "a\nb"}]
    many = [{"id": f"b{number}", "type": "shell"} for number in range(60)]
    hook(tmp_path, payload("Stop", background_tasks=odd, session_crons=[]))
    hook(tmp_path, payload("Stop", background_tasks=fine))
    hook(tmp_path, payload("Stop", background_tasks=many))

    first, second, third = lines(tmp_path, "claude-abc-123.jsonl")
    # Without the field it is not known what runs.
    assert "tasks" not in first
    assert first["crons"] == 0
    assert second["tasks"] == [{"id": "b1", "type": None}]
    tasks = third["tasks"]
    assert isinstance(tasks, list)
    assert len(tasks) == 50


def test_started_keeps_how_it_started(tmp_path: Path) -> None:
    hook(tmp_path, payload("SessionStart", source="compact"))
    hook(tmp_path, payload("SessionStart", source="other"))

    first, second = lines(tmp_path, "claude-abc-123.jsonl")
    assert first["source"] == "compact"
    assert "source" not in second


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
