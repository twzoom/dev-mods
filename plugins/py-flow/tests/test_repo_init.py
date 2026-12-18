"""Tests for `pr-flow init` (gh is stubbed)."""

import json
import os
import subprocess
import tomllib
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

from tests.test_pr_flow import pr_flow
from tests.test_pr_flow_merge import Fake

if TYPE_CHECKING:
    from collections.abc import Callable

repo_init = pr_flow.repo_init
ENTRIES = ".agents/worktrees/, .agents/plans/, .agents/mockups/, .agents/apps/, .claude/worktrees/, .claude/plans/, .claude/mockups/, .claude/apps/"
XDIST = (
    "init: pytest-xdist is missing, the full suite needs it: uv add --dev pytest-xdist"
)
PYPROJECT = '[dependency-groups]\ndev = ["pytest", "pytest-xdist>=3"]\n'


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
    (tmp_path / "pyproject.toml").write_text(PYPROJECT, encoding="utf-8")
    return tmp_path


@pytest.fixture
def fake(root: Path, monkeypatch: pytest.MonkeyPatch) -> Fake:
    stub = Fake(root)
    stub.on("gh label list", out="[]")
    monkeypatch.setattr(pr_flow.subprocess, "run", stub)
    return stub


@pytest.fixture
def init(capsys: pytest.CaptureFixture[str]) -> Callable[[], list[str]]:
    def _init() -> list[str]:
        assert pr_flow.main(["init"]) == 0, capsys.readouterr().err
        lines = capsys.readouterr().out.splitlines()
        assert lines[-3:] == repo_init.OFFERS.splitlines()
        return lines[:-3]

    return _init


def labels(*names: str) -> str:
    return json.dumps([{"name": name} for name in names])


def test_init_adds_everything_once(
    root: Path, fake: Fake, init: Callable[[], list[str]]
) -> None:
    assert init() == [
        "init: created the label merge:auto",
        "init: created the label merge:manual",
        "init: created the label model:balanced",
        "init: created the label model:balanced+plan",
        "init: created the label model:strongest",
        f"init: added to .gitignore: {ENTRIES}",
        "init: wrote a starter .agents/workflow.toml",
        "init: created AGENTS.md",
        "init: linked CLAUDE.md to AGENTS.md",
    ]
    assert fake.ran("gh label create merge:auto --color")
    ignored = (root / ".gitignore").read_text(encoding="utf-8").splitlines()
    assert ignored == ["# Issue workflow (local only)", *ENTRIES.split(", ")]
    before = {path: path.read_bytes() for path in root.rglob("*") if path.is_file()}
    fake.on(
        "gh label list",
        out=labels("merge:auto", "Merge:Manual", *repo_init.MODEL_LABELS),
    )
    fake.calls.clear()
    assert init() == ["init: nothing to change"]
    assert not fake.ran("gh label create")
    assert {p: p.read_bytes() for p in root.rglob("*") if p.is_file()} == before


@pytest.mark.parametrize("newline", [b"\n", b"\r\n"])
def test_init_keeps_existing_lines_and_files(
    root: Path, fake: Fake, init: Callable[[], list[str]], newline: bytes
) -> None:
    fake.on("gh label list", out=labels(*repo_init.LABELS))
    old = newline.join(
        [
            b"build/",
            *(entry.encode() for entry in ENTRIES.split(", ")[:4]),
            b"/.claude/worktrees/",
            b".claude/plans",
        ]
    )
    (root / ".gitignore").write_bytes(old)
    (root / ".claude").mkdir()
    (root / ".claude" / "workflow.toml").write_text("[broken\n", encoding="utf-8")
    assert init() == [
        "init: added to .gitignore: .claude/mockups/, .claude/apps/",
        "init: created AGENTS.md",
        "init: linked CLAUDE.md to AGENTS.md",
    ]
    added = [b"# Issue workflow (local only)", b".claude/mockups/", b".claude/apps/"]
    assert (root / ".gitignore").read_bytes() == (
        old + newline * 2 + newline.join(added) + newline
    )
    config = (root / ".claude" / "workflow.toml").read_text(encoding="utf-8")
    assert config == "[broken\n"


def test_init_forgets_the_statuses_answer(
    root: Path, fake: Fake, init: Callable[[], list[str]]
) -> None:
    cached = root / "common" / "pr-flow-statuses.json"
    cached.parent.mkdir()
    cached.write_text("{}", encoding="utf-8")
    assert "init: forgot whether the repository has issue statuses" in init()
    assert not cached.exists()


@pytest.mark.parametrize(
    "pyproject",
    [
        PYPROJECT,
        '[project]\ndependencies = ["pytest_xdist"]\n',
        '[project.optional-dependencies]\ntest = ["pytest-xdist[psutil]"]\n',
    ],
)
def test_init_finds_xdist(
    root: Path, fake: Fake, init: Callable[[], list[str]], pyproject: str
) -> None:
    (root / "pyproject.toml").write_text(pyproject, encoding="utf-8")
    assert XDIST not in init()


@pytest.mark.parametrize(
    "pyproject",
    ['[dependency-groups]\ndev = ["pytest-xdist-extra"]\n', "[project\n", None],
)
def test_init_names_the_command_adding_xdist(
    root: Path, fake: Fake, init: Callable[[], list[str]], pyproject: str | None
) -> None:
    path = root / "pyproject.toml"
    if pyproject is None:
        path.unlink()
    else:
        path.write_text(pyproject, encoding="utf-8")
    assert XDIST in init()
    assert not fake.ran("uv add")


def test_init_changes_no_file_when_github_cannot_be_reached(
    root: Path, fake: Fake, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.on("gh label list", rc=1, err="gh auth login required\n")
    assert pr_flow.main(["init"]) == 1
    assert capsys.readouterr().err.strip() == (
        "init failed: gh label list: gh auth login required"
    )
    assert not (root / ".gitignore").exists()
    assert not (root / ".claude").exists()


def test_starter_config_is_valid_and_documents_every_key() -> None:
    text = repo_init.STARTER.read_text(encoding="utf-8")
    loaded = pr_flow.workflow_config.parse(text)
    assert loaded == pr_flow.workflow_config.Config(default_merge="manual")
    assert tomllib.loads(text) == {"default_merge": "manual"}
    assert "pytest-xdist" in text
    for section, keys in pr_flow.workflow_config.SECTIONS.items():
        assert f"# [{section}]" in text
        for key in keys:
            assert f"#   {key} " in text


def test_this_repository_ignores_the_local_workflow_folders() -> None:
    repository = Path(__file__).parents[3]

    def ignored(path: str) -> bool:
        # Only the repository's own rules count, not the machine's global excludes.
        git = ["git", "-c", f"core.excludesFile={os.devnull}"]
        command = [*git, "check-ignore", "--no-index", "-q", path]
        code = subprocess.run(command, cwd=repository, check=False).returncode
        assert code in {0, 1}
        return code == 0

    assert all(ignored(f"{folder}file") for folder in repo_init.IGNORED)
    assert ignored(".claude/plans/sweep-state.txt")
    assert not ignored(".claude/workflow.toml")


@pytest.mark.parametrize("link", [b"", b"\r\n@AGENTS.md", b"\r\n@./AGENTS.md"])
def test_existing_instructions(
    root: Path, fake: Fake, init: Callable[[], list[str]], link: bytes
) -> None:
    shared = root / "AGENTS.md"
    shared.write_bytes(b"Keep this \xe2\x9c\x93")
    claude = root / "CLAUDE.md"
    data = b"# Claude\r\nReviewer model: opus" + link
    claude.write_bytes(data)
    init()
    init()
    assert shared.read_bytes() == b"Keep this \xe2\x9c\x93"
    assert claude.read_bytes() == (data if link else data + b"\r\n@AGENTS.md\r\n")


def test_init_refuses_aliased_instructions(root: Path, fake: Fake) -> None:
    shared = root / "AGENTS.md"
    shared.write_bytes(b"Owner instructions")
    (root / "CLAUDE.md").hardlink_to(shared)
    with pytest.raises(repo_init.InitError, match="linked"):
        repo_init.init(root)
    assert shared.read_bytes() == b"Owner instructions"
    assert not (root / ".gitignore").exists()
    assert not fake.calls


def test_init_refuses_dangling_instruction_link(root: Path, fake: Fake) -> None:
    target = root / "missing"
    try:
        (root / "CLAUDE.md").symlink_to(target)
    except OSError:
        pytest.skip("symlinks unavailable")
    with pytest.raises(repo_init.InitError, match=r"CLAUDE\.md"):
        repo_init.init(root)
    assert not target.exists()
    assert not fake.calls


def test_settings_consent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / ".claude/settings.local.json"
    path.parent.mkdir()
    path.write_bytes(b'{"env":{"keep":"yes"}}')
    calls = []
    monkeypatch.setattr(repo_init, "_gh", lambda *args: calls.append(args))
    remote = repo_init.github_repo.Remote("github.com", "example", "orchard")
    monkeypatch.setattr(repo_init.github_repo, "origin", lambda _root: remote)
    assert (
        repo_init.preferences(tmp_path, restore_directory=False, delete_heads=False)
        == repo_init.OFFERS
    )
    repo_init.preferences(tmp_path, restore_directory=False, delete_heads=True)
    assert calls == [
        (tmp_path, "repo", "edit", remote.slug, "--delete-branch-on-merge")
    ]
    assert path.read_bytes() == b'{"env":{"keep":"yes"}}'
    repo_init.preferences(tmp_path, restore_directory=True, delete_heads=False)
    assert len(calls) == 1
    assert json.loads(path.read_bytes())["env"] == {
        "keep": "yes",
        "CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR": "1",
    }
