"""Tests for the PreToolUse hook that keeps the main session out of worktrees."""

import importlib.util
import json
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable

HOOK = Path(__file__).parents[1] / "hooks" / "guard_worktree_cd.py"
_spec = importlib.util.spec_from_file_location("guard_worktree_cd", HOOK)
assert _spec is not None
assert _spec.loader is not None
guard = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(guard)

MAIN = "C:/dev/x"
INSIDE = "C:\\dev\\x\\.claude\\worktrees\\48"
BLOCKED_CD = "cd .claude/worktrees/48"


@pytest.mark.parametrize(
    "command",
    [
        "cd .agents/worktrees/48",
        "cd .claude/worktrees/48",
        r"cd .claude\worktrees\48 && git status",
        r"git status; cd C:\dev\x\.claude\worktrees\48",
        "pushd .claude/worktrees/48",
        r"Set-Location -Path .claude\worktrees\48",
        "sl .claude/worktrees/48",
        "chdir .claude/worktrees/48",
        "cd /c/dev/x/.claude/worktrees/48",
        r"cd /d C:\dev\x\.claude\worktrees\48",
        "bash -c 'cd .claude/worktrees/48'",
        "cd .claude/worktrees && cd 48",
    ],
)
def test_blocks_cd_into_worktree(command: str) -> None:
    assert guard.blocked(command, MAIN)


@pytest.mark.parametrize(
    "command",
    [
        "git status",
        "ls",
        "cd src",
        "cd -",
        "cd",
        "Pop-Location",
        "cd ../49",
        r"cd C:\dev\x && cd .claude/worktrees/48",
    ],
)
def test_blocks_any_command_inside_worktree(command: str) -> None:
    assert guard.blocked(command, INSIDE)


@pytest.mark.parametrize(
    "command",
    [
        r"cd C:\dev\x",
        "cd /c/dev/x && git status",
        r"Set-Location C:\dev\x; git status",
        "cd ../../..",
        "cd ~",
    ],
)
def test_allows_leaving_worktree(command: str) -> None:
    assert guard.blocked(command, INSIDE) is None


def test_allows_leaving_from_subfolder_to_non_worktree() -> None:
    assert guard.blocked("cd ../../..", INSIDE + "\\src") is None


@pytest.mark.parametrize(
    "command",
    [
        "git -C .claude/worktrees/48 status",
        "uv --directory .claude/worktrees/48 sync",
        "cat .claude/worktrees/48/README.md",
        "cd src",
        "cd docs && ls",
    ],
)
def test_allows_ordinary_commands(command: str) -> None:
    assert guard.blocked(command, MAIN) is None


def _payload(**extra: object) -> str:
    return json.dumps({"tool_input": {"command": BLOCKED_CD}, "cwd": MAIN, **extra})


def test_subagent_not_blocked(set_stdin: Callable[[str], None]) -> None:
    set_stdin(_payload(agent_id="abc", agent_type="reviewer"))
    assert guard.main() == 0


def test_main_blocks_with_message(
    set_stdin: Callable[[str], None], capfd: pytest.CaptureFixture[str]
) -> None:
    set_stdin(_payload())
    assert guard.main() == 2
    err = capfd.readouterr().err
    assert "git -C <worktree>" in err
    assert "uv --directory <worktree>" in err
    assert "absolute file paths" in err


def test_main_allows(set_stdin: Callable[[str], None]) -> None:
    set_stdin(json.dumps({"tool_input": {"command": "git status"}, "cwd": MAIN}))
    assert guard.main() == 0


def test_main_without_tool_input(set_stdin: Callable[[str], None]) -> None:
    set_stdin(json.dumps({"cwd": INSIDE}))
    assert guard.main() == 0


@pytest.mark.parametrize(
    "command",
    [
        "Push-Location .claude/worktrees/51",
        r"Push-Location -Path .claude\worktrees\51",
        "Push-Location .claude/worktrees/51 && git status",
        "git status; Push-Location .claude/worktrees/51",
        "push-location .claude/worktrees/51",
    ],
)
def test_push_location_into_worktree_blocked(command: str) -> None:
    message = guard.blocked(command, MAIN)
    assert message
    assert "git -C <worktree>" in message
    assert "enters a worktree" in message


@pytest.mark.parametrize(
    "command",
    [
        "Push-Location src",
        r"Push-Location -Path C:\dev\x\docs",
        "Push-Location docs && ls",
    ],
)
def test_push_location_outside_worktree_allowed(command: str) -> None:
    assert guard.blocked(command, MAIN) is None
