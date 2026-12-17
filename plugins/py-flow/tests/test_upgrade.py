"""In-place project upgrades."""

from pathlib import Path

import pytest

from tests.test_pr_flow import pr_flow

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
    released = Path(__file__).parent / "fixtures" / "released" / "prek.toml"
    old = released.read_text(encoding="utf-8")
    hooks.write_bytes(old.encode())
    preview = upgrade.run(tmp_path)
    assert ("0.9.0" if marker else "unversioned") in preview
    assert "Manual comparison only: .github/workflows/ci.yml" in preview
    assert '-id = "unref"' in preview
    assert "Not proposed: .github/workflows/merge.yml" in preview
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


STOCK_CI = "name: CI\non:\n  pull_request:\n"


@pytest.mark.parametrize(
    ("ci", "config", "skip", "proposed"),
    [
        (STOCK_CI, "", False, True),
        ("name: CI\non: [push, pull_request]\n", "", False, True),
        (STOCK_CI, "", True, False),
        (STOCK_CI, "no_ci = true\n", False, False),
        (None, "", False, False),
        ("name: Tests\non:\n  pull_request:\n", "", False, False),
        ("name: CI\non:\n  push:\n", "", False, False),
        ("name: CI\non:\n  pull_request_target:\n", "", False, False),
    ],
)
def test_merge_workflow(
    tmp_path: Path, ci: str | None, config: str, *, skip: bool, proposed: bool
) -> None:
    settings = tmp_path / ".agents/workflow.toml"
    settings.parent.mkdir()
    settings.write_text(config, encoding="utf-8")
    if ci is not None:
        path = tmp_path / ".github/workflows/ci.yml"
        path.parent.mkdir(parents=True)
        path.write_text(ci, encoding="utf-8")
    preview = upgrade.run(tmp_path, skip_ci=skip)
    assert ("Proposed: .github/workflows/merge.yml" in preview) is proposed
    if not skip:
        assert ("Not proposed: .github/workflows/merge.yml" in preview) is not proposed
    upgrade.run(tmp_path, preview.split()[-1], skip_ci=skip)
    assert (tmp_path / ".github/workflows/merge.yml").exists() is proposed


def test_previous_stock_rules_and_settings_refresh(tmp_path: Path) -> None:
    # As 0.17.0 released them.
    released = Path(__file__).parent / "fixtures" / "released-0.17.0"
    files = {
        ".agents/workflow.md": "templates/workflow.md",
        ".agents/workflow.toml": "scripts/workflow.starter.toml",
    }
    (tmp_path / ".agents").mkdir()
    for name, source in files.items():
        (tmp_path / name).write_bytes((released / Path(source).name).read_bytes())
    preview = upgrade.run(tmp_path)
    assert "Manual comparison only: workflow" not in preview
    upgrade.run(tmp_path, preview.split()[-1])
    for name, source in files.items():
        expected = (upgrade.PLUGIN / source).read_text(encoding="utf-8")
        assert (tmp_path / name).read_text(encoding="utf-8").endswith(expected)


def test_stock_templates_refresh(tmp_path: Path) -> None:
    config = tmp_path / ".agents/workflow.toml"
    config.parent.mkdir()
    # The templates as 0.16.0 released them.
    released = Path(__file__).parent / "fixtures" / "released"
    files = {
        ".github/workflows/ci.yml": "templates/ci.yml",
        "prek.toml": "templates/prek.toml",
        ".agents/workflow.toml": "scripts/workflow.starter.toml",
    }
    for name, source in files.items():
        target = tmp_path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes((released / Path(source).name).read_bytes())
    preview = upgrade.run(tmp_path)
    assert "Manual comparison only: .github" not in preview
    assert "Manual comparison only: prek.toml" not in preview
    upgrade.run(tmp_path, preview.split()[-1])
    for name, source in files.items():
        expected = (upgrade.PLUGIN / source).read_text(encoding="utf-8")
        assert (tmp_path / name).read_text(encoding="utf-8").endswith(expected)


def test_released_merge_workflow_refreshes(tmp_path: Path) -> None:
    (tmp_path / ".agents").mkdir()
    (tmp_path / ".agents/workflow.toml").touch()
    target = tmp_path / ".github/workflows/merge.yml"
    target.parent.mkdir(parents=True)
    released = Path(__file__).parent / "fixtures" / "released-0.23.0" / "merge.yml"
    target.write_bytes(released.read_bytes())
    preview = upgrade.run(tmp_path)
    assert "Manual comparison only: .github" not in preview
    upgrade.run(tmp_path, preview.split()[-1])
    current = (upgrade.PLUGIN / "templates/merge.yml").read_text(encoding="utf-8")
    assert target.read_text(encoding="utf-8") == current


def test_settings_consent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
    config = tmp_path / ".agents/workflow.toml"
    config.parent.mkdir()
    config.touch()
    assert pr_flow.main(["upgrade"]) == 0
    assert pr_flow.repo_init.OFFERS in capsys.readouterr().out
    assert not (tmp_path / ".claude/settings.local.json").exists()
