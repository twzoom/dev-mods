"""Shared fixtures for the setup tests."""

import io
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable


@pytest.fixture
def set_stdin(monkeypatch: pytest.MonkeyPatch) -> Callable[[str], None]:
    """Replace sys.stdin with a stand-in that has a binary buffer, like the real one."""

    def _set(text: str) -> None:
        stream = io.TextIOWrapper(io.BytesIO(text.encode("utf-8")), encoding="cp1252")
        monkeypatch.setattr("sys.stdin", stream)

    return _set
