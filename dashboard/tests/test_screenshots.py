"""The dashboard screenshot command reads the review app record."""

import json
import runpy
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).parents[1] / "screenshots.py"


def test_capture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    record = tmp_path / ".claude" / "apps" / "98.json"
    record.parent.mkdir(parents=True)
    record.write_text('{"port": 4181}', encoding="utf-8")
    worktree = tmp_path / ".claude" / "worktrees" / "98"
    worktree.mkdir(parents=True)
    monkeypatch.chdir(worktree)
    steps = tmp_path / "steps.json"
    steps.write_text(
        json.dumps([{"name": "repos", "width": 800, "height": 600}]),
        encoding="utf-8",
    )
    capture = runpy.run_path(str(SCRIPT))["capture"]
    monkeypatch.setitem(capture.__globals__, "browser", lambda: "chrome")

    def run(command: list[str], **kwargs: object) -> None:
        assert "http://127.0.0.1:4181/" in command
        assert "--window-size=800,600" in command
        assert kwargs["check"] is True
        target = next(word for word in command if word.startswith("--screenshot="))
        Path(target.removeprefix("--screenshot=")).write_bytes(b"PNG")

    monkeypatch.setattr(subprocess, "run", run)
    out = tmp_path / "out"
    capture(98, steps, out)
    assert (out / "01-repos.png").read_bytes() == b"PNG"

    def fail(command: list[str], **kwargs: object) -> None:
        raise subprocess.CalledProcessError(1, command)

    monkeypatch.setattr(subprocess, "run", fail)
    with pytest.raises(subprocess.CalledProcessError):
        capture(98, steps, out)

    monkeypatch.setattr(subprocess, "run", lambda *_args, **_kwargs: None)
    with pytest.raises(RuntimeError, match="did not create"):
        capture(98, steps, out)
    assert (out / "01-repos.png").read_bytes() == b"PNG"
    steps.write_text(
        json.dumps([{"name": "../bad", "width": 800, "height": 600}]),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="Invalid screenshot"):
        capture(98, steps, out)


def test_capture_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    capture = runpy.run_path(str(SCRIPT))["capture"]
    monkeypatch.setitem(capture.__globals__, "browser", lambda: "chrome")
    monkeypatch.setitem(capture.__globals__, "app_port", lambda _issue: 4181)
    steps = tmp_path / "steps.json"
    step = {"name": "pane", "width": 800, "height": 600}
    steps.write_text(
        json.dumps([{**step, "path": "/repos/atlas?pane=setup"}]), encoding="utf-8"
    )

    def run(command: list[str], **kwargs: object) -> None:
        url = "http://127.0.0.1:4181/?open=%2Frepos%2Fatlas%3Fpane%3Dsetup"
        assert url in command
        target = next(word for word in command if word.startswith("--screenshot="))
        Path(target.removeprefix("--screenshot=")).write_bytes(b"PNG")

    monkeypatch.setattr(subprocess, "run", run)
    capture(98, steps, tmp_path / "out")
    assert (tmp_path / "out" / "01-pane.png").is_file()
    for path in ("//host", "https://host/", "/a\\b", "/" + "a" * 201):
        steps.write_text(json.dumps([{**step, "path": path}]), encoding="utf-8")
        with pytest.raises(ValueError, match="Invalid screenshot path"):
            capture(98, steps, tmp_path / "out")
