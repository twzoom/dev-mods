"""Tests for the safe worktree removal of the scripted PR flow (#142)."""

import os
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

from tests.test_pr_flow import make_worktree, pr_flow

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

removal = pr_flow.removal
Process = removal.Process
GIT = shutil.which("git") or "git"
CMD = shutil.which("cmd") or "cmd"
windows_only = pytest.mark.skipif(sys.platform != "win32", reason="Windows file locks")

WT = Path("C:/repo/.claude/worktrees/4")
BASE_PYTHON = "C:\\uv\\python\\python.exe"


def git(folder: Path, *args: str) -> str:
    result = subprocess.run(
        [GIT, "-C", str(folder), *args], capture_output=True, text=True, check=True
    )
    return result.stdout


@pytest.fixture
def repo(tmp_path: Path) -> tuple[Path, Path]:
    """Return a repository and a half-removed worktree of its branch `issue/7-thing`."""
    root = tmp_path / "repo"
    (root / "src").mkdir(parents=True)
    git(root, "init", "-q", "-b", "main")
    git(root, "config", "user.name", "Test")
    git(root, "config", "user.email", "test@example.invalid")
    (root / ".gitignore").write_text(".venv/\n.claude/\n", encoding="utf-8")
    (root / ".gitattributes").write_text("*.txt text eol=crlf\n", encoding="utf-8")
    (root / "src" / "code.txt").write_text("one\ntwo\n", encoding="utf-8")
    (root / "src" / ".gitignore").write_text("*.log\n", encoding="utf-8")
    (root / "kept.txt").write_text("kept\n", encoding="utf-8")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "start")
    wt = root / ".claude" / "worktrees" / "7"
    git(root, "worktree", "add", "-q", str(wt), "-b", "issue/7-thing")
    # What a removal that stopped at a locked file leaves behind.
    (wt / ".git").unlink()
    shutil.rmtree(root / ".git" / "worktrees" / "7")
    (wt / ".gitignore").unlink()
    (wt / ".gitattributes").unlink()
    (wt / "src" / ".gitignore").unlink()
    (wt / "kept.txt").unlink()
    (wt / ".venv").mkdir()
    (wt / ".venv" / "python.exe").write_text("binary", encoding="utf-8")
    (wt / "src" / "run.log").write_text("log", encoding="utf-8")
    return root, wt


def test_leftover_changes_ignores_what_is_missing_or_ignored(
    repo: tuple[Path, Path],
) -> None:
    root, wt = repo
    assert removal.leftover_changes(root, wt, "issue/7-thing") == []
    assert git(root, "status", "--porcelain") == ""


def test_leftover_changes_lists_edited_and_new_files(repo: tuple[Path, Path]) -> None:
    root, wt = repo
    (wt / "src" / "code.txt").write_text("edited\n", encoding="utf-8")
    (wt / "src" / "new.py").write_text("new", encoding="utf-8")
    changes = removal.leftover_changes(root, wt, "issue/7-thing")
    assert changes == ["M src/code.txt", "? src/new.py"]


def test_leftover_changes_refuses_when_git_fails(repo: tuple[Path, Path]) -> None:
    root, wt = repo
    with pytest.raises(removal.RemovalError, match="git read-tree"):
        removal.leftover_changes(root, wt, "issue/8-gone")


def test_is_worktree_needs_a_live_git_dir(tmp_path: Path) -> None:
    wt = make_worktree(tmp_path)
    assert removal.is_worktree(wt)
    (tmp_path / "admin").rmdir()
    assert not removal.is_worktree(wt)
    (wt / ".git").unlink()
    assert not removal.is_worktree(wt)


def link_dir(link: Path, target: Path) -> None:
    """Make a junction on Windows (no privilege needed), else a symlink."""
    if sys.platform == "win32":
        subprocess.run(
            [CMD, "/c", "mklink", "/J", str(link), str(target)],
            capture_output=True,
            check=True,
        )
    else:
        link.symlink_to(target, target_is_directory=True)


@pytest.fixture
def outside(tmp_path: Path) -> Path:
    folder = tmp_path / "outside"
    folder.mkdir()
    (folder / "keep.txt").write_text("keep", encoding="utf-8")
    return folder


def test_delete_tree_handles_read_only_and_long_paths(tmp_path: Path) -> None:
    wt = make_worktree(tmp_path)
    deep = wt.joinpath(*["d" * 50] * 6)
    Path(removal._long(deep)).mkdir(parents=True)
    long_file = removal._long(deep / "file.txt")
    Path(long_file).write_text("x", encoding="utf-8")
    Path(long_file).chmod(stat.S_IREAD)
    read_only = wt / "ro.txt"
    read_only.write_text("x", encoding="utf-8")
    read_only.chmod(stat.S_IREAD)
    removal.delete_tree(wt)
    assert not wt.exists()


def test_delete_tree_never_enters_a_link(tmp_path: Path, outside: Path) -> None:
    wt = make_worktree(tmp_path)
    link_dir(wt / "link", outside)
    removal.delete_tree(wt)
    assert not wt.exists()
    assert (outside / "keep.txt").read_text(encoding="utf-8") == "keep"


def test_delete_tree_refuses_a_linked_worktree(tmp_path: Path, outside: Path) -> None:
    wt = tmp_path / ".claude" / "worktrees" / "7"
    wt.parent.mkdir(parents=True)
    link_dir(wt, outside)
    with pytest.raises(removal.RemovalError, match="link or junction"):
        removal.delete_tree(wt)
    assert (outside / "keep.txt").exists()


def test_delete_tree_names_the_file_it_cannot_delete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def locked(*_args: object, **_kwargs: object) -> None:
        raise PermissionError(13, "Access is denied", "\\\\?\\C:\\x\\held.dll")

    monkeypatch.setattr(removal.shutil, "rmtree", locked)
    with pytest.raises(removal.RemovalError) as error:
        removal.delete_tree(make_worktree(tmp_path))
    assert str(error.value) == "could not delete C:\\x\\held.dll: Access is denied"


@windows_only
def test_delete_tree_fails_on_a_held_file(tmp_path: Path) -> None:
    wt = make_worktree(tmp_path)
    held = wt / "held.dll"
    held.write_text("x", encoding="utf-8")
    with held.open(), pytest.raises(removal.RemovalError, match=r"delete .*held\.dll"):
        removal.delete_tree(wt)


def proc(pid: int, parent: int, exe: str, command: str, created: int = 0) -> object:
    return Process(pid, parent, created or pid, exe, command)


APP = ("webserver", "run")


@pytest.mark.parametrize(
    ("exe", "command"),
    [
        ("C:\\repo\\.claude\\worktrees\\4\\.venv\\Scripts\\ruff.exe", "ruff server"),
        (
            BASE_PYTHON,
            '"C:\\Repo\\.claude\\worktrees\\4\\.venv\\Scripts\\python.exe" x',
        ),
        ("C:\\uv.exe", "uv run --directory C:\\repo\\.claude\\worktrees\\4 pytest"),
        ("C:\\uv.exe", 'uv run --directory="C:/repo/.claude/worktrees/4/" pytest'),
        ("", "uv --project C:/repo/.claude/worktrees/4 run x"),
        (
            "C:\\main\\.venv\\Scripts\\webserver.exe",
            "webserver run C:\\repo\\.claude\\worktrees\\4\\src\\app.py --x",
        ),
        (BASE_PYTHON, "python -m webserver run C:/repo/.claude/worktrees/4/src/app.py"),
    ],
)
def test_worktree_processes_selects_what_runs_from_it(exe: str, command: str) -> None:
    process = proc(10, 1, exe, command)
    assert removal.worktree_processes([process], WT, [APP]) == [process]


@pytest.mark.parametrize(
    ("app", "found"),
    [((), False), (APP, True), (("webserver.exe", "run"), True), (("x", "run"), False)],
)
def test_worktree_processes_finds_only_the_configured_app_program(
    app: tuple[str, ...], *, found: bool
) -> None:
    process = proc(
        10, 1, BASE_PYTHON, "python -m webserver run C:/repo/.claude/worktrees/4/a.py"
    )
    assert removal.worktree_processes([process], WT, [app]) == (
        [process] if found else []
    )


def test_worktree_processes_finds_the_program_of_any_listed_app() -> None:
    process = proc(
        10, 1, BASE_PYTHON, "python -m other run C:/repo/.claude/worktrees/4/a.py"
    )
    apps = [APP, ("other", "run")]
    assert removal.worktree_processes([process], WT, apps) == [process]


@pytest.mark.parametrize(
    "command",
    [
        "webserver run C:/repo/.claude/worktrees/43/a.py",
        "webserver run C:/elsewhere/a.py",
        "webserver",
        "edit C:/repo/.claude/worktrees/4/a.py webserver",
        "rg webserver C:/repo/.claude/worktrees/4/src",
        "webserver config show C:/repo/.claude/worktrees/4/x",
        "webserver run --x C:/repo/.claude/worktrees/4/a.py",
    ],
)
def test_worktree_processes_needs_the_program_then_a_path_inside(command: str) -> None:
    process = proc(10, 1, BASE_PYTHON, command)
    assert removal.worktree_processes([process], WT, [APP]) == []


@pytest.mark.parametrize(
    ("exe", "command"),
    [
        ("C:\\pwsh.exe", "pwsh -c cd C:\\repo\\.claude\\worktrees\\4"),
        ("C:\\edit.exe", "edit C:\\repo\\.claude\\worktrees\\4\\src\\app.py"),
        ("C:\\uv.exe", "uv run --directory .claude/worktrees/4 pytest"),
        ("C:\\uv.exe", "uv run --directory C:\\repo\\.claude\\worktrees\\43 pytest"),
        ("C:\\repo\\.claude\\worktrees\\43\\.venv\\Scripts\\python.exe", "python"),
        ("", ""),
    ],
)
def test_worktree_processes_leaves_others(exe: str, command: str) -> None:
    assert removal.worktree_processes([proc(10, 1, exe, command)], WT) == []


def test_worktree_processes_takes_descendants_but_not_own_line() -> None:
    inside = "C:\\repo\\.claude\\worktrees\\4\\.venv\\Scripts\\python.exe"
    root = proc(10, 1, inside, "python", created=100)
    child = proc(11, 10, "C:\\git.exe", "git gc", created=101)
    older = proc(12, 10, "C:\\other.exe", "other", created=50)  # reused parent pid
    parent = proc(2, 1, inside, "python", created=1)
    own = proc(os.getpid(), 2, "C:\\python.exe", "pr_flow", created=200)
    found = removal.worktree_processes([root, child, older, parent, own], WT)
    assert found == [root, child]


@pytest.fixture
def no_wait(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(removal.time, "sleep", lambda _seconds: None)


def test_stop_processes_keeps_tracking_an_orphaned_descendant(
    monkeypatch: pytest.MonkeyPatch, no_wait: None
) -> None:
    inside = "C:\\repo\\.claude\\worktrees\\4\\.venv\\Scripts\\python.exe"
    root = proc(10, 1, inside, "python")
    child = proc(11, 10, "C:\\git.exe", "git gc")
    listings = [[root, child]]
    killed: list[int] = []
    monkeypatch.setattr(
        removal, "list_processes", lambda: listings.pop() if listings else [child]
    )
    monkeypatch.setattr(removal, "_kill", killed.append)
    with pytest.raises(removal.RemovalError, match=r"pid 11 \(git gc\)"):
        removal.stop_processes(WT)
    assert killed[:2] == [10, 11]


def test_stop_processes_never_kills_a_reused_pid(
    monkeypatch: pytest.MonkeyPatch, no_wait: None
) -> None:
    inside = "C:\\repo\\.claude\\worktrees\\4\\.venv\\Scripts\\python.exe"
    listings = [[proc(10, 1, "C:\\new.exe", "new", created=99)]]
    first = [proc(10, 1, inside, "python", created=10)]
    answers = [first]
    killed: list[int] = []
    monkeypatch.setattr(
        removal, "list_processes", lambda: answers.pop() if answers else listings[0]
    )
    monkeypatch.setattr(removal, "_kill", killed.append)
    removal.stop_processes(WT)
    assert killed == [10]


@pytest.mark.parametrize(("returncode", "out"), [(1, ""), (0, ""), (0, "[{}]")])
def test_list_processes_refuses_a_bad_listing(
    monkeypatch: pytest.MonkeyPatch, returncode: int, out: str
) -> None:
    monkeypatch.setattr(removal.sys, "platform", "win32")
    monkeypatch.setattr(
        removal.subprocess,
        "run",
        lambda args, **_: subprocess.CompletedProcess(args, returncode, out, ""),
    )
    with pytest.raises(removal.RemovalError, match="could not list processes"):
        removal.list_processes()


def test_probe_free_leaves_a_free_folder(tmp_path: Path) -> None:
    wt = make_worktree(tmp_path)
    removal.probe_free(wt)
    assert removal.is_worktree(wt)


def test_recover_probe_restores_an_interrupted_probe(tmp_path: Path) -> None:
    wt = make_worktree(tmp_path)
    moved = wt.with_name("7.removing")
    wt.rename(moved)
    removal.recover_probe(wt)
    assert wt.is_dir()
    assert not moved.exists()
    moved.mkdir()
    with pytest.raises(removal.RemovalError, match="both"):
        removal.recover_probe(wt)


@pytest.fixture
def spawn() -> Iterator[Callable[..., subprocess.Popen[bytes]]]:
    """Start processes that are killed again after the test."""
    started: list[subprocess.Popen[bytes]] = []

    def _spawn(args: list[str], cwd: Path) -> subprocess.Popen[bytes]:
        process = subprocess.Popen(args, cwd=cwd, stdout=subprocess.DEVNULL)
        started.append(process)
        time.sleep(1)
        return process

    yield _spawn
    for process in started:
        process.kill()
        process.wait()


@windows_only
def test_probe_free_detects_a_cwd_holder(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    spawn: Callable[..., subprocess.Popen[bytes]],
) -> None:
    monkeypatch.setattr(removal, "PROBE_ATTEMPTS", 1)
    wt = make_worktree(tmp_path)
    (wt / "sub").mkdir()
    spawn([sys.executable, "-c", "import time; time.sleep(60)"], wt / "sub")
    with pytest.raises(removal.RemovalError, match=r"nothing was deleted.*/cd"):
        removal.probe_free(wt)
    assert removal.is_worktree(wt)


@windows_only
def test_stop_processes_stops_a_real_one(
    tmp_path: Path, spawn: Callable[..., subprocess.Popen[bytes]]
) -> None:
    wt = make_worktree(tmp_path)
    exe = wt / "ping.exe"
    shutil.copy(Path(os.environ["SYSTEMROOT"]) / "System32" / "PING.EXE", exe)
    process = spawn([str(exe), "-n", "60", "127.0.0.1"], tmp_path)
    removal.stop_processes(wt)
    assert process.wait(timeout=10) is not None
    removal.delete_tree(wt)
    assert not wt.exists()


def test_no_listing_off_windows(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Elsewhere nothing asks PowerShell or calls `taskkill`."""

    def refuse(*_args: object, **_kwargs: object) -> None:
        pytest.fail("a Windows tool was run")

    monkeypatch.setattr(removal.sys, "platform", "darwin")
    monkeypatch.setattr(removal.subprocess, "run", refuse)
    wt = make_worktree(tmp_path)
    removal.stop_processes(wt, [APP])
    assert removal.holder_text(wt) == removal.REMEDY
