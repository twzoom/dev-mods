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
        "git branch -D x",
        "git branch -dr origin/x",
        "git branch new",
        "git branch new 2>/dev/null",
        "git tag v1",
        "git worktree remove x",
        "git rm a.py",
        "git add .",
        "git apply x.patch",
        "git stash show && git stash drop",
        "git config user.name x",
        "git update-ref -d refs/heads/x",
        "env git push",
        "timeout 5 git push",
        "for x in a; do git push; done",
        'echo "$(git push)"',
        "gh pr -R o/r merge 7",
        "gh pr checkout 7",
        "gh issue delete 7",
        "gh workflow run ci.yml",
        "gh api -X POST repos/o/r/issues",
        "gh api --method=DELETE repos/o/r/issues/1",
        "gh api repos/o/r/issues -f title=x",
        "gh api graphql -f query='mutation { x }'",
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
        "cat > review.md <<'EOF'\ngit push is missing (see #3)\ngit commit\nEOF",
        "git branch --show-current",
        "git branch -avv",
        "git branch 2>/dev/null",
        "git config user.name 2>&1",
        "git branch --contains abc",
        "git tag -l 'v*'",
        "git worktree list",
        "git stash list",
        "git remote -v",
        "git config user.name",
        "git config --get core.hooksPath",
        "git --version",
        "gh pr checks 7 --watch",
        "gh run view 5 --log-failed",
        "gh search issues x",
        "gh api repos/o/r/pulls/7/files --paginate",
        "gh api -X GET search/issues -f q=x",
        "gh api graphql -f query='query { viewer { login } }'",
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
