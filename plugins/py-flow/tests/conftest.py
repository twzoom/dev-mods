"""Shared fixtures for the hook tests."""

import io
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

# The repository root: a uv project with ruff.
ROOT = Path(__file__).parents[3]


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
