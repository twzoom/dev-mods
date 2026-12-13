"""Migration uses Git registration and never overwrites existing files."""

import subprocess
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from pathlib import Path

import pytest

from tests.test_pr_flow import pr_flow


def test_migration(tmp_path: Path) -> None:
    def git(*args: str) -> str:
        return subprocess.check_output(["git", *args], cwd=tmp_path, encoding="utf-8")

    git("init")
    git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "commit",
        "--allow-empty",
        "-m",
        "Initial",
    )
    old = tmp_path / ".claude"
    new = tmp_path / ".agents"
    git("worktree", "add", "-b", "issue/7-test", str(old / "worktrees/7"))
    git("worktree", "add", "-b", "other", str(old / "worktrees/9"))
    (old / "plans").mkdir()
    for name in ("workflow.toml", "plans/7.md", "plans/ideas.md", "settings.json"):
        (old / name).write_text(name, encoding="utf-8")
    (new / "plans").mkdir(parents=True)
    duplicate = new / "plans/7.md"
    duplicate.touch()
    with pytest.raises(pr_flow.workflow_paths.ConflictError):
        pr_flow.cmd_migrate(tmp_path)
    assert (old / "workflow.toml").exists()
    assert duplicate.read_bytes() == b""
    duplicate.unlink()
    pr_flow.cmd_migrate(tmp_path)
    assert (new / "plans/7.md").read_bytes() == b"plans/7.md"
    assert (new / "workflow.toml").exists()
    assert (
        git("-C", str(new / "worktrees/7"), "branch", "--show-current").strip()
        == "issue/7-test"
    )
    assert (old / "worktrees/9").is_dir()
    assert (old / "settings.json").exists()
    assert (old / "plans/ideas.md").exists()
    assert git(
        "check-ignore", ".agents/worktrees/7", ".agents/plans/7.md"
    ).splitlines() == [".agents/worktrees/7", ".agents/plans/7.md"]
    assert "nothing to move" in pr_flow.cmd_migrate(tmp_path)
