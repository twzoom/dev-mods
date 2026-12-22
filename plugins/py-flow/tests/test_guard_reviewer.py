"""Tests for the PreToolUse hook that keeps the reviewer agent read-only."""

import importlib.util
import json
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable

HOOK = Path(__file__).parents[1] / "hooks" / "guard_reviewer.py"
_spec = importlib.util.spec_from_file_location("guard_reviewer", HOOK)
assert _spec is not None
assert _spec.loader is not None
guard = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(guard)


@pytest.mark.parametrize(
    "command",
    [
        "git push",
        "py-check -C tree",
        "git -C .claude/worktrees/7 commit -m x",
        "git -c core.editor=true --no-pager rebase main",
        "git status && git push origin HEAD",
        "git status\ngit reset --hard",
        "GIT_EDITOR=true git merge main",
        "git checkout -- a.py",
        "git switch main",
        "git -C tree restore .",
        "git stash",
        "git clean -fd",
        "bash -c 'git push'",
        "gh pr merge 7 --squash",
        "gh issue comment 7 --body x",
        "pr-flow ship 7 --body x",
    ],
)
def test_blocks_changes(command: str) -> None:
    assert guard.blocked(command)


@pytest.mark.parametrize(
    "command",
    [
        "git -C .claude/worktrees/7 diff --stat origin/main...HEAD",
        "git log --grep push",
        "git merge-base origin/main HEAD",
        "grep -n 'x; git push' README.md",
        "gh issue view 7",
        "gh pr diff 7",
        "pr-flow issue 7",
        "pr-flow paths 7",
        "py-check -C .claude/worktrees/7 --no-fix",
        "echo 'unbalanced",
        "",
    ],
)
def test_allows_reading(command: str) -> None:
    assert guard.blocked(command) is None


@pytest.mark.parametrize("agent", ["py-flow:reviewer", "py_flow_reviewer"])
@pytest.mark.parametrize(
    ("command", "code"),
    [
        (r".\plugins\py-flow\bin\py-check.cmd -C tree", 2),
        (r".\plugins\py-flow\bin\pr-flow.cmd ship 7", 2),
        (r".\plugins\py-flow\bin\py-check.cmd -C tree --no-fix", 0),
        (r".\plugins\py-flow\bin\pr-flow.cmd paths 7", 0),
        (r"git -C my\ project push", 2),
        (r"git -C my\ project status", 0),
    ],
)
def test_shell_paths(
    set_stdin: Callable[[str], None], agent: str, command: str, code: int
) -> None:
    set_stdin(json.dumps({"tool_input": {"command": command}, "agent_type": agent}))
    assert guard.main() == code


@pytest.mark.parametrize("agent", ["py-flow:planner", "py_flow_planner"])
@pytest.mark.parametrize(
    "command", ["git commit -m x", "git push", "gh issue comment 7 --body x"]
)
def test_planner_is_guarded(
    set_stdin: Callable[[str], None], agent: str, command: str
) -> None:
    set_stdin(json.dumps({"tool_input": {"command": command}, "agent_type": agent}))
    assert guard.main() == 2


@pytest.mark.parametrize(
    ("agent", "exit_code"),
    [
        ("py-flow:reviewer", 2),
        ("py_flow_reviewer", 2),
        ("general-purpose", 0),
        (None, 0),
    ],
)
def test_acts_on_the_reviewer_only(
    set_stdin: Callable[[str], None],
    capsys: pytest.CaptureFixture[str],
    agent: str | None,
    exit_code: int,
) -> None:
    payload = {"tool_input": {"command": "git push"}, "agent_type": agent}
    set_stdin(json.dumps(payload))

    assert guard.main() == exit_code
    assert ("read-only" in capsys.readouterr().err) == (exit_code == 2)
