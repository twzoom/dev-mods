"""Tests for the review app of the scripted PR flow: start, stop and stop-before-cleanup."""

import json
import os
import subprocess
import sys
import time
from typing import TYPE_CHECKING

import pytest

from tests.test_pr_flow import make_worktree, pr_flow, use_project_config
from tests.test_pr_flow_merge import Fake, pr_json

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

PID = 999_999_999  # no such process: nothing real is ever signaled
PORT = 8599
STARTED = "Thu Dec 24 09:00:00 2026"


class FakeProcess:
    """Stands in for the Popen of the app; `alive` False means it exited at once."""

    def __init__(self, *, alive: bool = True) -> None:
        """Set the pid and whether the process keeps running."""
        self.pid = PID
        self.alive = alive

    def poll(self) -> int | None:
        """Return None while running, else an exit code."""
        return None if self.alive else 1


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    make_worktree(tmp_path)
    (tmp_path / "gitdir").mkdir()
    use_project_config(tmp_path)
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
    monkeypatch.setattr(pr_flow.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(pr_flow.removal, "started", lambda _pid: STARTED)
    return tmp_path


@pytest.fixture
def fake(root: Path, monkeypatch: pytest.MonkeyPatch) -> Fake:
    stub = Fake(root)
    stub.on("branch --list issue/7-", out="issue/7-thing\n")
    stub.on("rev-parse issue/", out="a" * 40 + "\n")
    stub.on("gh pr list", out=pr_json("MERGED", head="a" * 40))
    stub.on("branch --show-current", out="main\n")
    monkeypatch.setattr(pr_flow.subprocess, "run", stub)
    return stub


@pytest.fixture
def started(monkeypatch: pytest.MonkeyPatch) -> list[list[str]]:
    """Patch Popen and the port helpers; return the commands started."""
    commands: list[list[str]] = []

    def popen(args: list[str], **_: object) -> FakeProcess:
        commands.append(args)
        return FakeProcess()

    monkeypatch.setattr(pr_flow.subprocess, "Popen", popen)
    monkeypatch.setattr(pr_flow, "free_port", lambda: PORT)
    monkeypatch.setattr(pr_flow, "port_open", lambda _port: True)
    return commands


def write_record(root: Path) -> Path:
    record = root / ".claude" / "apps" / "7.json"
    record.parent.mkdir(parents=True)
    record.write_text(
        json.dumps({"pid": PID, "port": PORT, "started": STARTED}), encoding="utf-8"
    )
    return record


@pytest.fixture
def run_cmd(capsys: pytest.CaptureFixture[str]) -> Callable[..., tuple[int, str]]:
    def _run(*argv: str) -> tuple[int, str]:
        code = pr_flow.main(list(argv))
        captured = capsys.readouterr()
        return code, (captured.out if code == 0 else captured.err).strip()

    return _run


def test_review_starts_app_on_test_data_and_prints_link(
    root: Path,
    started: list[list[str]],
    run_cmd: Callable[..., tuple[int, str]],
) -> None:
    code, message = run_cmd("review", "7")
    assert code == 0
    assert f"http://localhost:{PORT}" in message
    command = started[0]
    assert command[-2:] == ["--", "--test-data"]
    assert str(root / ".claude" / "worktrees" / "7") in command
    record = json.loads((root / ".claude" / "apps" / "7.json").read_text("utf-8"))
    assert record == {"pid": PID, "port": PORT, "started": STARTED}


@pytest.mark.usefixtures("root", "started")
@pytest.mark.parametrize(
    ("platform", "expected"),
    [("win32", (0x0800_0200, False)), ("darwin", (0, True))],
)
def test_review_starts_app_without_a_window(
    platform: str,
    expected: tuple[int, bool],
    monkeypatch: pytest.MonkeyPatch,
    run_cmd: Callable[..., tuple[int, str]],
) -> None:
    """Windows: a hidden console; elsewhere: a process group of its own."""
    flags: list[object] = []

    def popen(_args: list[str], **kwargs: object) -> FakeProcess:
        flags.append((kwargs["creationflags"], kwargs["start_new_session"]))
        return FakeProcess()

    monkeypatch.setattr(pr_flow.subprocess, "Popen", popen)
    monkeypatch.setattr(pr_flow.sys, "platform", platform)
    # The constants exist on Windows only.
    for name, value in (
        ("CREATE_NO_WINDOW", 0x0800_0000),
        ("CREATE_NEW_PROCESS_GROUP", 0x0000_0200),
    ):
        monkeypatch.setattr(pr_flow.subprocess, name, value, raising=False)
    code, _message = run_cmd("review", "7")
    assert code == 0
    assert flags == [expected]


def test_review_restarts_a_running_app(
    root: Path,
    monkeypatch: pytest.MonkeyPatch,
    started: list[list[str]],
    run_cmd: Callable[..., tuple[int, str]],
) -> None:
    killed: list[int] = []
    monkeypatch.setattr(pr_flow, "kill_tree", killed.append)
    write_record(root)
    code, _message = run_cmd("review", "7")
    assert code == 0
    assert len(started) == 1
    assert killed == [PID]


@pytest.mark.usefixtures("fake")
def test_review_fails_when_app_exits(
    root: Path,
    monkeypatch: pytest.MonkeyPatch,
    run_cmd: Callable[..., tuple[int, str]],
) -> None:
    monkeypatch.setattr(
        pr_flow.subprocess, "Popen", lambda *_a, **_k: FakeProcess(alive=False)
    )
    monkeypatch.setattr(pr_flow, "free_port", lambda: PORT)
    monkeypatch.setattr(pr_flow, "port_open", lambda _port: False)
    code, message = run_cmd("review", "7")
    assert code == 1
    assert message.startswith("start app failed:")
    assert not (root / ".claude" / "apps" / "7.json").exists()


def test_stop_without_app(run_cmd: Callable[..., tuple[int, str]]) -> None:
    code, message = run_cmd("stop", "7")
    assert code == 0
    assert message == "#7: no review app running"


def test_stop_kills_and_forgets_the_app(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    killed: list[int] = []
    monkeypatch.setattr(pr_flow, "kill_tree", killed.append)
    record = write_record(root)
    code, message = run_cmd("stop", "7")
    assert code == 0
    assert message == "#7: review app stopped"
    assert killed == [PID]
    assert not record.exists()
    assert fake.calls == []


@pytest.mark.parametrize(
    ("record", "now"),
    [
        ({"pid": PID, "started": STARTED}, "Sat Dec 26 10:00:00 2026"),
        ({"pid": PID}, STARTED),  # written by an older version
    ],
)
def test_stop_spares_a_process_that_got_the_pid(
    root: Path,
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
    record: dict[str, object],
    now: str,
) -> None:
    killed: list[int] = []
    monkeypatch.setattr(pr_flow, "kill_tree", killed.append)
    monkeypatch.setattr(pr_flow.removal, "started", lambda _pid: now)
    path = write_record(root)
    path.write_text(json.dumps(record), encoding="utf-8")
    assert run_cmd("stop", "7") == (0, "#7: no review app running")
    assert killed == []
    assert not path.exists()


def test_started_names_a_process() -> None:
    process = subprocess.Popen([sys.executable, "-c", "input()"], stdin=subprocess.PIPE)
    with process:
        first = pr_flow.removal.started(process.pid)
        assert first
        assert pr_flow.removal.started(process.pid) == first
        process.kill()


def test_cleanup_stops_the_app_before_removing_the_worktree(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    order: list[str] = []
    monkeypatch.setattr(pr_flow, "kill_tree", lambda _pid: order.append("stop"))
    original = fake.__call__

    def tracking(args: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        if "worktree" in args and "remove" in args:
            order.append("remove")
        return original(args, **kwargs)

    monkeypatch.setattr(pr_flow.subprocess, "run", tracking)
    write_record(root)
    code, _message = run_cmd("cleanup", "7")
    assert code == 0
    assert order == ["stop", "remove"]


def test_cleanup_explains_a_locked_worktree(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake.on(
        "worktree remove",
        rc=1,
        err="error: failed to delete: Permission denied\n",
    )
    monkeypatch.setattr(pr_flow.removal, "stop_processes", lambda *_args: None)
    wt = root / ".claude" / "worktrees" / "7"
    holder = pr_flow.removal.Process(99, 1, 1, "", f"editor {wt}/a.py")
    monkeypatch.setattr(pr_flow.removal, "list_processes", lambda: [holder])
    code, message = run_cmd("cleanup", "7")
    assert code == 1
    assert "Permission denied" in message
    assert "/cd" in message
    assert "likely held by pid 99" in message
    assert not fake.ran("branch -D")


@pytest.mark.parametrize(
    ("config", "error"),
    [
        ("", "the review app needs a [visible] section in .claude/workflow.toml"),
        (
            "[visible]\n",
            "the review app needs [visible] review_app or app in .claude/workflow.toml",
        ),
    ],
)
def test_review_without_app_fails(
    root: Path,
    started: list[list[str]],
    run_cmd: Callable[..., tuple[int, str]],
    config: str,
    error: str,
) -> None:
    (root / ".claude" / "workflow.toml").write_text(config, encoding="utf-8")
    assert run_cmd("review", "7") == (1, f"config failed: {error}")
    assert started == []


def test_review_runs_the_configured_app_with_placeholders(
    root: Path,
    started: list[list[str]],
    run_cmd: Callable[..., tuple[int, str]],
) -> None:
    (root / ".claude" / "workflow.toml").write_text(
        '[visible]\napp = ["serve", "{worktree}/app", "--port={port}"]\n',
        encoding="utf-8",
    )
    assert run_cmd("review", "7")[0] == 0
    wt = root / ".claude" / "worktrees" / "7"
    assert started == [
        ["uv", "run", "--directory", str(wt), "serve", f"{wt}/app", f"--port={PORT}"]
    ]


def test_review_prefers_review_app_and_falls_back_to_app(
    root: Path,
    monkeypatch: pytest.MonkeyPatch,
    started: list[list[str]],
    run_cmd: Callable[..., tuple[int, str]],
) -> None:
    monkeypatch.setattr(pr_flow, "kill_tree", lambda _pid: None)
    config = root / ".claude" / "workflow.toml"
    wt = root / ".claude" / "worktrees" / "7"
    config.write_text(
        '[visible]\napp = ["serve", "--test"]\nreview_app = ["serve", "--copy"]\n',
        encoding="utf-8",
    )
    assert run_cmd("review", "7")[0] == 0
    config.write_text('[visible]\napp = ["serve", "--test"]\n', encoding="utf-8")
    assert run_cmd("review", "7")[0] == 0
    config.write_text('[visible]\nreview_app = ["serve", "--copy"]\n', encoding="utf-8")
    assert run_cmd("review", "7")[0] == 0
    base = ["uv", "run", "--directory", str(wt), "serve"]
    assert started == [[*base, "--copy"], [*base, "--test"], [*base, "--copy"]]


# A parent with one child, as `uv run` with the app; both write nothing but the child's pid.
TREE = """
import pathlib, signal, subprocess, sys, time
if sys.argv[2] == "stubborn":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)  # the child inherits it
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
pathlib.Path(sys.argv[1]).write_text(str(child.pid))
time.sleep(60)
"""


def running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


@pytest.mark.skipif(sys.platform == "win32", reason="process groups")
@pytest.mark.parametrize("mode", ["polite", "stubborn"])
def test_kill_tree_ends_the_whole_process_group(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    monkeypatch.setattr(pr_flow, "APP_STOP_WAIT", 1)
    pid_file = tmp_path / "child"
    parent = subprocess.Popen(
        [sys.executable, "-c", TREE, str(pid_file), mode], start_new_session=True
    )
    deadline = time.monotonic() + 30
    while not (pid_file.exists() and pid_file.read_text()):
        assert time.monotonic() < deadline
        time.sleep(0.05)
    child = int(pid_file.read_text())
    pr_flow.kill_tree(parent.pid)
    # The orphaned child is reaped by the system, which may lag a moment.
    while running(child):
        assert time.monotonic() < deadline
        time.sleep(0.05)
    assert parent.wait(timeout=10) is not None


@pytest.mark.skipif(sys.platform == "win32", reason="process groups")
def test_kill_tree_ignores_a_gone_process() -> None:
    pr_flow.kill_tree(PID)
