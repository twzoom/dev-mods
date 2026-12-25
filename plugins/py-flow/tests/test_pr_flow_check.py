"""Tests for the check and checked commands of the scripted PR flow."""

import json
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

from tests.test_pr_flow import HEAD, make_worktree, pr_flow, use_project_config
from tests.test_pr_flow_merge import Fake
from tests.test_pr_flow_review import PID, PORT, STARTED, FakeProcess

if TYPE_CHECKING:
    from collections.abc import Callable

NEW_HEAD = "def67890" * 5
SHOTS = "screenshots.py run"


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    wt = make_worktree(tmp_path)
    (wt / "scripts").mkdir()
    (wt / "scripts" / "screenshots.py").write_text("", encoding="utf-8")
    (tmp_path / "gitdir").mkdir()
    use_project_config(tmp_path)
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
    monkeypatch.setattr(pr_flow.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(pr_flow.removal, "started", lambda _pid: STARTED)
    return tmp_path


@pytest.fixture
def fake(root: Path, monkeypatch: pytest.MonkeyPatch) -> Fake:
    stub = Fake(root)
    stub.on("--absolute-git-dir", out=f"{root / 'gitdir'}\n")
    stub.on("rev-parse HEAD", out=f"{HEAD}\n")
    monkeypatch.setattr(pr_flow.subprocess, "run", stub)
    return stub


@pytest.fixture
def killed(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """Stub the app's process and port; return the process ids stopped."""
    pids: list[int] = []
    monkeypatch.setattr(pr_flow.subprocess, "Popen", lambda *_a, **_k: FakeProcess())
    monkeypatch.setattr(pr_flow, "free_port", lambda: PORT)
    monkeypatch.setattr(pr_flow, "port_open", lambda _port: True)
    monkeypatch.setattr(pr_flow, "kill_tree", pids.append)
    return pids


@pytest.fixture
def run_cmd(capsys: pytest.CaptureFixture[str]) -> Callable[..., tuple[int, str]]:
    def _run(*argv: str) -> tuple[int, str]:
        code = pr_flow.main(list(argv))
        captured = capsys.readouterr()
        return code, (captured.out if code == 0 else captured.err).strip()

    return _run


def check_args(root: Path) -> tuple[str, ...]:
    steps = str(root / "steps.json")
    return ("check", "7", "--steps", steps, "--out", str(root / "shots"))


def app_record(root: Path) -> Path:
    return root / ".claude" / "apps" / "7.json"


def record_file(root: Path) -> Path:
    return root / "gitdir" / "pr-flow-ui-check-ok"


def test_check_runs_screenshots_and_stops_app(
    root: Path,
    fake: Fake,
    killed: list[int],
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(root)
    code, message = run_cmd("check", "7", "--steps", "steps.json", "--out", "shots")
    assert code == 0
    assert message.endswith("; app stopped")
    wt = root / ".claude" / "worktrees" / "7"
    shots = next(call for call in fake.calls if SHOTS in call)
    assert shots == (
        f"uv --directory {wt} run python scripts/screenshots.py run --issue 7 "
        f"--steps {Path('steps.json').resolve()} --out {Path('shots').resolve()}"
    )
    assert killed == [PID]
    assert not app_record(root).exists()


def test_check_starts_app_not_review_app(
    root: Path,
    fake: Fake,
    killed: list[int],
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    commands: list[list[str]] = []

    def popen(args: list[str], **_: object) -> FakeProcess:
        commands.append(args)
        return FakeProcess()

    monkeypatch.setattr(pr_flow.subprocess, "Popen", popen)
    (root / ".claude" / "workflow.toml").write_text(
        '[visible]\napp = ["serve", "--test"]\nreview_app = ["serve", "--copy"]\n'
        'screenshots = "scripts/screenshots.py"\n',
        encoding="utf-8",
    )
    code, _message = run_cmd(*check_args(root))
    assert code == 0
    assert [command[-1] for command in commands] == ["--test"]
    assert killed == [PID]


def test_check_stops_app_when_screenshots_fail(
    root: Path,
    fake: Fake,
    killed: list[int],
    run_cmd: Callable[..., tuple[int, str]],
) -> None:
    fake.on(SHOTS, rc=1, err="uv: noise\nscreenshots: step 2 (click): gone\n")
    code, message = run_cmd(*check_args(root))
    assert code == 1
    assert message == (
        "screenshots failed: screenshots: step 2 (click): gone; app stopped"
    )
    assert killed == [PID]
    assert not app_record(root).exists()


def test_check_stops_app_when_app_does_not_start(
    root: Path,
    fake: Fake,
    killed: list[int],
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        pr_flow.subprocess, "Popen", lambda *_a, **_k: FakeProcess(alive=False)
    )
    monkeypatch.setattr(pr_flow, "port_open", lambda _port: False)
    code, message = run_cmd(*check_args(root))
    assert code == 1
    assert message.startswith("start app failed:")
    assert message.endswith("; app stopped")
    assert killed == [PID]
    assert not app_record(root).exists()
    assert not fake.ran(SHOTS)


@pytest.mark.usefixtures("killed")
def test_check_falls_back_to_main_checkout_script(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    (root / ".claude" / "worktrees" / "7" / "scripts" / "screenshots.py").unlink()
    code, _message = run_cmd(*check_args(root))
    assert code == 0
    shots = next(call for call in fake.calls if SHOTS in call)
    assert shots.startswith(f"uv --directory {root} run python ")


def test_check_refuses_dirty_worktree(
    root: Path,
    fake: Fake,
    killed: list[int],
    run_cmd: Callable[..., tuple[int, str]],
) -> None:
    fake.on("status --porcelain", out=" M file.py\n")
    code, message = run_cmd(*check_args(root))
    assert code == 1
    assert "is dirty" in message
    assert killed == []
    assert not app_record(root).exists()
    assert not fake.ran(SHOTS)


@pytest.mark.usefixtures("fake", "killed")
def test_check_counts_only_numbered_screenshots(
    root: Path, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    out = root / "shots"
    out.mkdir()
    for name in ("01-home.png", "02-page.png", "error.png", "mockup.png", "03-x.txt"):
        (out / name).write_bytes(b"")
    code, message = run_cmd(*check_args(root))
    assert code == 0
    assert message == f"#7: 2 screenshots of {HEAD[:8]} in {out}; app stopped"


@pytest.mark.usefixtures("fake")
def test_checked_records_head_and_note(
    root: Path, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    code, message = run_cmd(
        "checked", "7", "--note", "matches\r\nthe mockup", "--head", HEAD[:7].upper()
    )
    assert code == 0
    assert message == f"#7: UI check recorded at {HEAD[:8]}"
    record = json.loads(record_file(root).read_text(encoding="utf-8"))
    assert record == {"head": HEAD, "note": "matches the mockup"}


@pytest.mark.usefixtures("fake")
def test_checked_requires_note(
    root: Path,
    run_cmd: Callable[..., tuple[int, str]],
    capsys: pytest.CaptureFixture[str],
) -> None:
    with pytest.raises(SystemExit):
        pr_flow.main(["checked", "7"])
    capsys.readouterr()  # argparse's usage message
    code, message = run_cmd("checked", "7", "--note", " \n ")
    assert code == 1
    assert message == "note failed: --note is empty"
    assert not record_file(root).exists()


def test_checked_refuses_dirty_worktree(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("status --porcelain", out=" M file.py\n")
    code, message = run_cmd("checked", "7", "--note", "ok")
    assert code == 1
    assert "is dirty" in message
    assert not record_file(root).exists()


@pytest.mark.parametrize("head", [NEW_HEAD[:8], HEAD[:6], "not-a-sha"])
@pytest.mark.usefixtures("fake")
def test_checked_refuses_head_mismatch(
    root: Path, run_cmd: Callable[..., tuple[int, str]], head: str
) -> None:
    code, message = run_cmd("checked", "7", "--note", "ok", "--head", head)
    assert code == 1
    assert message.startswith("head failed:")
    assert not record_file(root).exists()


def test_ui_check_record_is_stale_after_new_commit(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    wt = root / ".claude" / "worktrees" / "7"
    assert pr_flow.ui_check_record(wt) is None
    run_cmd("checked", "7", "--note", "ok")
    assert pr_flow.ui_check_record(wt) == {"head": HEAD, "note": "ok"}
    fake.on("rev-parse HEAD", out=f"{NEW_HEAD}\n")
    assert pr_flow.ui_check_record(wt) is None


@pytest.mark.usefixtures("fake")
def test_ui_check_record_for_given_head(
    root: Path, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    wt = root / ".claude" / "worktrees" / "7"
    run_cmd("checked", "7", "--note", "ok")
    assert pr_flow.ui_check_record(wt, HEAD) == {"head": HEAD, "note": "ok"}
    assert pr_flow.ui_check_record(wt, NEW_HEAD) is None


@pytest.mark.parametrize(
    "case",
    [
        ("", "check needs a [visible] section in .claude/workflow.toml"),
        (
            '[visible]\napp = ["x"]\n',
            "check needs [visible] screenshots in .claude/workflow.toml",
        ),
        (
            '[visible]\nreview_app = ["x"]\nscreenshots = "s.py"\n',
            "check needs [visible] app in .claude/workflow.toml",
        ),
    ],
)
def test_check_without_screenshot_script_fails(
    root: Path,
    fake: Fake,
    killed: list[int],
    run_cmd: Callable[..., tuple[int, str]],
    case: tuple[str, str],
) -> None:
    config, error = case
    (root / ".claude" / "workflow.toml").write_text(config, encoding="utf-8")
    assert run_cmd(*check_args(root)) == (1, f"config failed: {error}")
    assert killed == []
    assert not fake.ran(SHOTS)
