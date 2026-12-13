"""Exercise Codex registration in isolated homes through the workflow CLI."""

import importlib.util
import shutil
from pathlib import Path

import pytest

SCRIPT = Path(__file__).parents[1] / "scripts" / "pr_flow.py"
_spec = importlib.util.spec_from_file_location("pr_flow", SCRIPT)
assert _spec is not None
assert _spec.loader is not None
flow = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(flow)
profiles = flow.profiles
REVIEW = "py_flow_reviewer.toml"
RESEARCH = "py_flow_researcher.toml"


@pytest.fixture(autouse=True)
def isolated(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep both installation scopes and simulated plugin upgrades disposable."""
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "user"))
    monkeypatch.setattr(flow, "project_root", lambda: tmp_path)
    source = tmp_path / "source"
    shutil.copytree(profiles.SOURCE, source)
    monkeypatch.setattr(profiles, "SOURCE", source)


def check() -> int:
    """Run the read-only command."""
    return flow.main(["profiles", "check"])


def install(scope: str) -> int:
    """Explicitly install both profiles."""
    return flow.main(["profiles", "install", "--scope", scope])


@pytest.mark.parametrize(("scope", "home"), [("project", ".codex"), ("user", "user")])
def test_lifecycle(tmp_path: Path, scope: str, home: str) -> None:
    folder = tmp_path / home / "agents"
    assert check() == 1
    assert not folder.exists()
    with pytest.raises(SystemExit):
        flow.main(["profiles", "install"])
    assert install(scope) == 0
    assert check() == 0
    path = folder / REVIEW
    before = path.stat().st_mtime_ns
    assert install(scope) == 0
    assert path.stat().st_mtime_ns == before
    original = path.read_bytes()
    source = profiles.SOURCE / REVIEW
    source.write_bytes(source.read_bytes() + b"\n# upgrade\n")
    assert check() == 1
    assert path.read_bytes() == original
    assert install(scope) == 0
    assert path.read_bytes().endswith(b"# upgrade\n")
    assert check() == 0


@pytest.mark.parametrize("content", [b"# personal\n", b"invalid =", b""])
def test_protect_edits(tmp_path: Path, content: bytes) -> None:
    assert install("user") == 0
    path = tmp_path / "user" / "agents" / REVIEW
    data = (
        path.read_bytes() + content
        if content
        else (profiles.SOURCE / REVIEW).read_bytes()
    )
    path.write_bytes(data)
    assert check() == 1
    assert install("user") == 1
    assert path.read_bytes() == data


def test_conflicts(tmp_path: Path) -> None:
    assert install("project") == 0
    assert install("user") == 1
    folder = tmp_path / "user" / "agents"
    assert not folder.exists()
    folder.mkdir(parents=True)
    original = tmp_path / ".codex" / "agents" / REVIEW
    shutil.copyfile(original, folder / REVIEW)
    assert check() == 1
    assert install("project") == 1


@pytest.mark.parametrize("file", ["agents/custom.toml", "config.toml"])
def test_duplicate_name_prevents_partial_install(tmp_path: Path, file: str) -> None:
    folder = tmp_path / ".codex"
    path = folder / file
    path.parent.mkdir(parents=True)
    path.write_text(
        '[agents.py_flow_reviewer]\nname="custom"'
        if file == "config.toml"
        else 'name="py_flow_reviewer"',
        encoding="utf-8",
    )
    assert install("project") == 1
    assert not (folder / "agents" / RESEARCH).exists()


def test_linked_folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    folder = tmp_path / ".codex" / "agents"
    monkeypatch.setattr(Path, "is_symlink", lambda path: path == folder)
    assert install("project") == 1
    assert not folder.exists()


def test_split_scopes(tmp_path: Path) -> None:
    assert install("project") == 0
    folder = tmp_path / "user" / "agents"
    folder.mkdir(parents=True)
    (tmp_path / ".codex" / "agents" / REVIEW).rename(folder / REVIEW)
    assert check() == 1
    assert install("user") == 1


def test_shared_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / ".codex"))
    assert install("user") == 0
    assert check() == 0
    assert install("project") == 0
    assert (tmp_path / ".codex" / "agents" / REVIEW).is_file()
