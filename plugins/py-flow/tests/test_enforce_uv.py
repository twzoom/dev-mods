"""Tests for the PreToolUse hook that forces Python tooling through uv."""

import importlib.util
import json
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable

HOOK = Path(__file__).parents[1] / "hooks" / "enforce_uv.py"
_spec = importlib.util.spec_from_file_location("enforce_uv", HOOK)
assert _spec is not None
assert _spec.loader is not None
enforce_uv = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(enforce_uv)

BLOCKED = [
    "python -V",
    "pip install requests",
    "cd x && pytest -q",
    "FOO=1 ruff check .",
    "uv pip install requests",
    "python.exe -V",
    ".venv/Scripts/python -V",
    r".venv\Scripts\python.exe -V",
    "py -m pytest",
    "& python -V",
    "python3.14 -V",
    "pythonw app.py",
    "pip3.14 list",
    "env python -V",
    "env -i FOO=1 python -V",
    "time pytest",
    "nohup pyrefly check",
    "xargs -n1 python",
    "sudo pip install x",
    "Start-Process -FilePath python",
    "(python -V)",
    "echo $(python -V)",
    "echo `python -V`",
    "bash -c 'python -V'",
    'sh -c "ls; pytest"',
    "cmd /c python -V",
    'powershell -NoProfile -Command "python -V"',
    "pwsh -c mutmut run",
    "ls | prek run",
    "git status\npython -V",
    "uv run pip install requests",
    "uv run pip3.14 list",
    "uv run python -m pip install requests",
    "uv run --python 3.14 python -I -m pip list",
    "uv run --with requests pip install x",
    "uv run -m pip install requests",
    "uvx pip install requests",
    "uv tool run pip list",
    "bash -c 'uv run pip install x'",
]

ALLOWED = [
    "uv run pytest",
    "uv run python -V",
    "uv run --with requests python x.py",
    "uv add requests",
    "uvx ruff check",
    "git status",
    "grep python README.md",
    "Get-Command python",
    "bash scripts/build.sh",
    "pyproject-fmt pyproject.toml",
    "uv run --with pip python x.py",
    "uv run python -m pytest",
    "uv run python tools/pip_report.py",
    "uv run -m pytest",
    "uv run",
    "uvx --from pip-audit pip-audit",
    "uv tool install ruff",
    "",
]


@pytest.mark.parametrize("command", BLOCKED)
def test_blocks_bare_tools(command: str) -> None:
    assert enforce_uv.blocked(command)


@pytest.mark.parametrize("command", ALLOWED)
def test_allows_uv_and_unrelated_commands(command: str) -> None:
    assert enforce_uv.blocked(command) is None


def test_uv_pip_has_specific_message() -> None:
    assert "uv add" in enforce_uv.blocked("uv pip install x")


def test_pip_through_uv_points_at_uv_add() -> None:
    message = enforce_uv.blocked("uv run python -m pip install x")
    assert "uv.lock" in message
    assert "uv add" in message


def test_quoted_text_is_not_exempt() -> None:
    # Known limitation, documented in CLAUDE.md: quotes are not honored.
    message = enforce_uv.blocked("git commit -m 'fix; pytest passes'")
    assert "git commit -F" in message


@pytest.mark.parametrize(
    ("command", "exit_code"), [("python -V", 2), ("uv run python -V", 0)]
)
def test_main_exit_code(
    command: str,
    exit_code: int,
    set_stdin: Callable[[str], None],
    capsys: pytest.CaptureFixture[str],
) -> None:
    payload = json.dumps({"tool_input": {"command": command}})
    set_stdin(payload)
    assert enforce_uv.main() == exit_code
    assert bool(capsys.readouterr().err) == (exit_code == 2)
