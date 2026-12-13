"""In-place project upgrades."""

from typing import TYPE_CHECKING

import pytest

from tests.test_pr_flow import pr_flow

if TYPE_CHECKING:
    from pathlib import Path

upgrade = pr_flow.upgrade
Conflict = pr_flow.workflow_paths.ConflictError


@pytest.mark.parametrize("base", [".claude", ".agents"])
@pytest.mark.parametrize("marker", ["", "# py-flow version: 0.9.0\r\n"])
def test_upgrade(tmp_path: Path, base: str, marker: str) -> None:
    config = tmp_path / base / "workflow.toml"
    config.parent.mkdir()
    settings = b'default_merge = "auto"\r\n'
    config.write_bytes(marker.encode() + settings)
    kept = {
        ".agents/workflow.md": "Local rules",
        ".claude/plans/1.md": "plan",
        ".agents/plans/1-review.md": "review",
        ".claude/worktrees/1/local": "unfinished",
        ".github/workflows/ci.yml": "custom CI",
        "AGENTS.md": "custom guidance",
    }
    for name, value in kept.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value.encode())
    claude = tmp_path / "CLAUDE.md"
    claude.write_bytes(b"custom\r\nnotes")
    hooks = tmp_path / "prek.toml"
    current = (upgrade.PLUGIN / "templates/prek.toml").read_text(encoding="utf-8")
    old = (
        current[: current.index('id = "unref"')]
        + current[current.index('id = "typos"') :]
    )
    hooks.write_bytes(old.encode())
    preview = upgrade.run(tmp_path)
    assert ("0.9.0" if marker else "unversioned") in preview
    assert "Manual comparison only: .github/workflows/ci.yml" in preview
    assert '+id = "unref"' in preview
    assert "+@AGENTS.md" in preview
    assert "py-check --full" in preview
    assert hooks.read_bytes() == old.encode()
    assert config.read_bytes() == marker.encode() + settings
    assert claude.read_bytes() == b"custom\r\nnotes"
    assert "Recover" in upgrade.run(tmp_path, preview.split()[-1])
    assert config.read_bytes().endswith(settings)
    assert hooks.read_bytes() == current.encode()
    assert claude.read_bytes() == b"custom\r\nnotes\r\n@AGENTS.md\r\n"
    for name, value in kept.items():
        assert (tmp_path / name).read_bytes() == value.encode()
    assert "already current" in upgrade.run(tmp_path)


def test_skip_ci(tmp_path: Path) -> None:
    config = tmp_path / ".agents/workflow.toml"
    config.parent.mkdir()
    config.touch()
    ci = tmp_path / ".github/workflows/ci.yml"
    ci.parent.mkdir(parents=True)
    ci.write_bytes(b"custom")
    preview = upgrade.run(tmp_path, skip_ci=True)
    assert "ci.yml" not in preview
    assert "--skip-ci --apply" in preview
    token = preview.split()[-1]
    with pytest.raises(Conflict, match="preview changed"):
        upgrade.run(tmp_path, token)
    ci.write_bytes(b"\xff")
    assert "upgrade --skip-ci and py-check" in upgrade.run(
        tmp_path, token, skip_ci=True
    )
    assert ci.read_bytes() == b"\xff"


def test_stale(tmp_path: Path) -> None:
    config = tmp_path / ".claude/workflow.toml"
    config.parent.mkdir()
    config.touch()
    token = upgrade.run(tmp_path).split()[-1]
    config.write_bytes(b"# changed")
    with pytest.raises(Conflict, match="preview changed"):
        upgrade.run(tmp_path, token)
    assert list(tmp_path.rglob("*")) == [config.parent, config]


@pytest.mark.parametrize("item", ["workflow.toml", "plans/7-review.md", "worktrees/7"])
def test_duplicate(tmp_path: Path, item: str) -> None:
    for base in (".agents", ".claude"):
        path = tmp_path / base / item
        path.parent.mkdir(parents=True)
        path.touch()
    with pytest.raises(Conflict, match="duplicate"):
        upgrade.run(tmp_path)
    assert not (tmp_path / "AGENTS.md").exists()


def test_link(tmp_path: Path) -> None:
    config = tmp_path / ".claude/workflow.toml"
    config.parent.mkdir()
    config.touch()
    (tmp_path / "CLAUDE.md").hardlink_to(config)
    with pytest.raises(Conflict, match="unlinked"):
        upgrade.run(tmp_path)
