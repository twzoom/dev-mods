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

COMMIT = "git commit -m \"$(cat <<'EOF'\n{}\nEOF\n)\""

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
    'echo "$(pytest)"',
    "uv run python -mpip list",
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
    "for f in a b; do pytest $f; done",
    "if pytest -q; then echo ok; else python x.py; fi",
    "while ! pytest; do sleep 1; done",
    "timeout 60 pytest",
    "timeout -k 5 1.5m pytest",
    'echo "$(echo (a); pytest)"',
    'echo "$(cat <<EOF\ntext\nEOF\npytest)"',
]

ALLOWED = [
    "uv --directory . run pytest",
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


@pytest.mark.parametrize(
    "command",
    [
        "git commit -m 'fix; pytest passes'",
        'git commit -m "fix; pytest passes"',
        r'echo "say \"hello; python\""',
        "cat <<'EOF'\npytest\n; ruff\nEOF\n",
        "cat <<-END\npip list\n\tEND\n",
        "bash -c 'echo \"ok; pytest\"'",
        COMMIT.format("Fix the parser (see #3) so `pytest -q` works"),
        COMMIT.format('Say "hi" (it\'s #3)\npytest passes; `ruff` too'),
    ],
)
def test_literal_text(command: str) -> None:
    assert enforce_uv.blocked(command) is None


@pytest.mark.parametrize(
    "command",
    [
        "python -V",
        "python3.14 -c 'print(42); print(1)'",
        "pytest -q",
        "ruff check .",
        "pyrefly check",
        "mutmut run",
        "prek run",
    ],
)
@pytest.mark.parametrize(
    "host",
    [
        {"tool_name": "Bash", "permission_mode": "default"},
        {"tool_name": "PowerShell", "permission_mode": "default"},
        {"tool_name": "Bash", "turn_id": "abc"},
    ],
)
def test_rewrite(
    command: str,
    host: dict[str, str],
    set_stdin: Callable[[str], None],
    capsys: pytest.CaptureFixture[str],
) -> None:
    inputs = {"command": command, "timeout": 5000}
    set_stdin(json.dumps({**host, "tool_input": inputs}))
    assert enforce_uv.main() == 0
    result = capsys.readouterr()
    assert not result.err
    output = json.loads(result.out)["hookSpecificOutput"]
    assert output["hookEventName"] == "PreToolUse"
    assert output["updatedInput"] == {**inputs, "command": "uv run " + command}
    assert output.get("permissionDecision") == ("allow" if "turn_id" in host else None)


@pytest.mark.parametrize(
    "command",
    [
        "python -m pip install x",
        "python -Im pip list",
        "python -Impip list",
        "uv run python -Im pip list",
        "uv run python -Impip list",
        "cat <<<foo\npytest -q",
        "pip>log list",
        "pytest>log",
        "uv --directory . pip list",
        "uv --directory . run pip list",
        "xargs -n 1 python",
        "sudo -u user pytest",
        "python -I -m 'pip' list",
        "pip list",
        "uv pip list",
        "uv run pip list",
        "pytest && echo ok",
        "pytest | cat",
        "ruff check; echo ok",
        "env pytest",
        "bash -lc 'echo ok; pytest'",
        "cat <<EOF\ntext\nEOF\npytest",
        "echo 'text'; python",
        "python $(pytest)",
        "py -V",
        "python.exe -V",
        "python <<EOF\npass\nEOF",
    ],
)
def test_no_rewrite(
    command: str, set_stdin: Callable[[str], None], capsys: pytest.CaptureFixture[str]
) -> None:
    set_stdin(
        json.dumps(
            {
                "tool_name": "Bash",
                "permission_mode": "default",
                "tool_input": {"command": command},
            }
        )
    )
    assert enforce_uv.main() == 2
    result = capsys.readouterr()
    assert not result.out
    assert "Blocked" in result.err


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
