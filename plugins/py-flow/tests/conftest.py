"""Shared fixtures for the hook tests."""

import io
import shutil
import sys
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

# The repository root: a uv project with ruff.
ROOT = Path(__file__).parents[3]
# A hook started as a script finds the modules beside it.
sys.path.insert(0, str(Path(__file__).parents[1] / "hooks"))


@pytest.fixture(autouse=True)
def dashboard_event_directory(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Keep workflow test notifications outside the real dashboard state."""
    if module := sys.modules.get("dashboard_events"):
        monkeypatch.setattr(module, "event_directory", lambda: tmp_path / "events")


@pytest.fixture(autouse=True)
def no_programs(monkeypatch: pytest.MonkeyPatch) -> None:
    """Find no program on the machine, so configured commands reach the stubs as written."""
    monkeypatch.setattr(shutil, "which", lambda *_args, **_kwargs: None)


@pytest.fixture
def set_stdin(monkeypatch: pytest.MonkeyPatch) -> Callable[[str], None]:
    """Replace sys.stdin with a stand-in that has a binary buffer, like the real one."""

    def _set(text: str) -> None:
        stream = io.TextIOWrapper(io.BytesIO(text.encode("utf-8")), encoding="cp1252")
        monkeypatch.setattr("sys.stdin", stream)

    return _set


@pytest.fixture
def project_tmp() -> Iterator[Path]:
    """Yield a scratch directory inside the project (hooks only lint project files)."""
    with tempfile.TemporaryDirectory(dir=ROOT, prefix="tmp_hook_") as name:
        yield Path(name)
