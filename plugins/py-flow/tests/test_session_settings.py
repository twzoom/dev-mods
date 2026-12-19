"""Evidence for the running turn, independent of launch arguments."""

import json
import time
from typing import TYPE_CHECKING

from tests.test_pr_flow import pr_flow

if TYPE_CHECKING:
    from pathlib import Path

    import pytest

settings = pr_flow.launch.session_settings
SESSION = "12345678-abcd-abcd-abcd-123456789abc"


def test_current_turn(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    monkeypatch.setenv("CODEX_THREAD_ID", SESSION)
    folder = tmp_path / "sessions/2026/11/20"
    folder.mkdir(parents=True)
    path = folder / f"rollout-{SESSION}.jsonl"

    def emit(kind: str, **payload: object) -> None:
        with path.open("a", encoding="utf-8") as stream:
            print(json.dumps({"type": kind, "payload": payload}), file=stream)

    emit("session_meta", id=SESSION)
    emit("event_msg", type="task_started", turn_id="now")
    emit("turn_context", turn_id="now", cwd=str(tmp_path), model="m", effort="high")
    emit(
        "response_item",
        type="message",
        role="user",
        content=[{"text": "<environment_context>"}],
    )
    emit(
        "response_item",
        type="message",
        role="user",
        content=[{"text": "Work --ticket example"}],
    )
    emit("token_usage_record", thread_id=SESSION, turn_id="previous", model="m")
    assert settings.actual("codex", tmp_path) == settings.UNKNOWN
    emit("token_usage_record", thread_id=SESSION, turn_id="now", model="m")
    assert settings.actual("codex", tmp_path) == ("m", "high")
    assert settings.actual(
        "codex", tmp_path, settings.prompt_hash("Work --ticket example")
    ) == ("m", "high")
    assert settings.actual("codex", tmp_path, "wrong") == settings.UNKNOWN
    assert settings.actual("codex", tmp_path.parent) != ("m", "high")
    emit("token_usage_record", thread_id=SESSION, turn_id="now", model="other")
    assert settings.actual("codex", tmp_path) == ("other", None)
    emit("event_msg", type="model_rerouted")
    assert settings.actual("codex", tmp_path) == settings.UNKNOWN
    emit("event_msg", type="task_started", turn_id="next")
    emit("token_usage_record", thread_id=SESSION, turn_id="next", model="m")
    assert settings.actual("codex", tmp_path)[1] is None


def test_claude_tool(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings.Path, "home", lambda: tmp_path)
    monkeypatch.setattr(settings.time, "sleep", lambda _: None)
    hook = tmp_path / ".py-flow" / "verification" / SESSION
    hook.parent.mkdir(parents=True)
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", SESSION)
    monkeypatch.setenv("CLAUDE_EFFORT", "medium")
    folder = tmp_path / "projects/test"
    folder.mkdir(parents=True)
    path = folder / f"{SESSION}.jsonl"
    call = {
        "id": "call",
        "type": "tool_use",
        "name": "Bash",
        "input": {"command": "pr-flow coding 4 --verify --host claude"},
    }
    row = {
        "sessionId": SESSION,
        "cwd": str(tmp_path),
        "type": "assistant",
        "effort": "medium",
        "message": {"model": "claude-sonnet-4-6", "content": [call]},
    }
    prompt = (
        json.dumps({"type": "user", "promptId": "p", "message": {"content": "Work"}})
        + "\n"
    )
    path.write_text(prompt + json.dumps(row), encoding="utf-8")

    def capture(prompt_id: str = "p", level: str = "medium") -> None:
        hook.write_text(
            json.dumps(
                {
                    "session_id": SESSION,
                    "transcript_path": str(path),
                    "tool_use_id": "call",
                    "prompt_id": prompt_id,
                    "effort": {"level": level},
                    "time": time.time(),
                }
            ),
            encoding="utf-8",
        )

    capture()
    actual = settings.actual("claude", tmp_path)
    assert settings.matches("claude", "sonnet", actual[0])
    assert actual[1] == "medium"
    assert not settings.matches("claude", "opus", actual[0])
    assert settings.actual("claude", tmp_path) == settings.UNKNOWN
    capture()
    monkeypatch.delenv("CLAUDE_EFFORT")
    assert settings.actual("claude", tmp_path)[1] is None
    for other in ({"isSidechain": True}, {"type": "user"}, {"sessionId": "other"}):
        capture()
        path.write_text(prompt + json.dumps(row | other), encoding="utf-8")
        assert settings.actual("claude", tmp_path) == settings.UNKNOWN
    # A switch to high during the medium request: the hook and Bash already say high.
    monkeypatch.setenv("CLAUDE_EFFORT", "high")
    path.write_text(prompt + json.dumps(row), encoding="utf-8")
    capture(level="high")
    assert settings.actual("claude", tmp_path)[1] is None
    # The next prompt runs at high and verifies, also against its launch's prompt.
    fresh = prompt.replace('"p"', '"q"')
    path.write_text(fresh + json.dumps(row | {"effort": "high"}), encoding="utf-8")
    capture("q", "high")
    assert (
        settings.actual("claude", tmp_path, settings.prompt_hash("Work"))[1] == "high"
    )
    # Evidence from an earlier prompt, or a launch whose initial prompt differs, fails.
    capture("p", "high")
    assert settings.actual("claude", tmp_path) == settings.UNKNOWN
    capture("q", "high")
    other = settings.prompt_hash("Resume --ticket other")
    assert settings.actual("claude", tmp_path, other) == settings.UNKNOWN


def test_parallel_tools(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CLAUDE_EFFORT", "medium")
    path = tmp_path / f"{SESSION}.jsonl"

    def call(name: str) -> dict[str, object]:
        command = {"command": "pr-flow coding 4 --verify --host claude"}
        block = {"id": name, "type": "tool_use", "name": "Bash", "input": command}
        return {
            "sessionId": SESSION,
            "cwd": str(tmp_path),
            "type": "assistant",
            "effort": "medium",
            "message": {"model": f"model-{name}", "content": [block]},
        }

    def result(name: str) -> dict[str, object]:
        block = {"type": "tool_result", "tool_use_id": name, "content": "Done"}
        return {"type": "user", "promptId": "p", "message": {"content": [block]}}

    def observe(*rows: dict[str, object]) -> tuple[str | None, str | None]:
        prompt = {"type": "user", "promptId": "p", "message": {"content": "Work"}}
        path.write_text("\n".join(map(json.dumps, [prompt, *rows])), encoding="utf-8")
        evidence = {
            "prompt_id": "p",
            "tool_use_id": "check",
            "effort": {"level": "medium"},
        }
        return settings.claude(path, SESSION, tmp_path, evidence)

    # Another tool finishes first and a further call follows. The check still finds its own call.
    rows = [call("skill"), call("check"), result("skill"), call("later")]
    assert observe(*rows) == ("model-check", "medium")
    # A call that already has its result is not the one running now.
    assert observe(*rows, result("check")) == settings.UNKNOWN
