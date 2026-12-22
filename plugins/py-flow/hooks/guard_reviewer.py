"""PreToolUse hook: keep the reviewer and planner agents from committing, pushing or merging.

Their instructions say they are read-only, but they have the Bash tool. This hook
blocks (exit 2) what would change history, the working tree or the pull request: git's
history and working-tree commands, the `gh` commands that change an issue or a PR, and
mutating workflow commands.
Best-effort when the host supplies the agent's identity: scripts and variables evade it.
"""

import json
import shlex
import sys
from pathlib import PurePath
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Iterator

READ_ONLY = {
    "py-flow:planner",
    "py_flow_planner",
    "py-flow:reviewer",
    "py_flow_reviewer",
}
GIT_WRITES = {
    "am",
    "checkout",
    "cherry-pick",
    "clean",
    "commit",
    "merge",
    "pull",
    "push",
    "rebase",
    "reset",
    "restore",
    "revert",
    "stash",
    "switch",
}
# Git's own options that take a separate value.
GIT_VALUE_OPTIONS = {"-C", "-c", "--git-dir", "--work-tree"}
GH_WRITES = {"close", "comment", "create", "edit", "merge", "ready", "reopen", "review"}
SHELLS = {"bash", "sh", "zsh", "powershell", "pwsh", "cmd"}
SHELL_COMMAND_FLAGS = {"-c", "-lc", "-command", "/c", "/k"}
SEPARATORS = ";&|()\n"
MESSAGE = (
    "Blocked: '{what}'. Planners and reviewers are read-only: they never commit, push, "
    "merge, change the working tree through git, or change an issue or PR. "
    "Write what should change in your plan or review file."
)


def _segments(command: str, escape: str) -> Iterator[list[str]]:
    """Split a command into its simple commands; separators inside quotes don't count."""
    lexer = shlex.shlex(command, posix=True, punctuation_chars=SEPARATORS)
    lexer.whitespace = " \t\r"
    lexer.whitespace_split = True
    lexer.escape = escape
    lexer.commenters = ""
    try:
        tokens = list(lexer)
    except ValueError:  # unbalanced quotes
        tokens = command.split()
    segment: list[str] = []
    for token in tokens:
        if set(token) <= set(SEPARATORS):
            yield segment
            segment = []
        else:
            segment.append(token)
    yield segment


def _git_subcommand(args: list[str]) -> str:
    i = 0
    while i < len(args) and args[i].startswith("-"):
        i += 2 if args[i] in GIT_VALUE_OPTIONS else 1
    return args[i] if i < len(args) else ""


def _blocked_segment(tokens: list[str]) -> str | None:
    # Leading VAR=value assignments.
    while tokens and "=" in tokens[0]:
        tokens = tokens[1:]
    if not tokens:
        return None
    name = PurePath(tokens[0].replace("\\", "/")).name.lower()
    program = name.removesuffix(".exe").removesuffix(".cmd")
    args = tokens[1:]
    what = None
    if program == "git" and (sub := _git_subcommand(args)) in GIT_WRITES:
        what = f"git {sub}"
    elif program == "gh" and args[:1] in (["pr"], ["issue"]) and args[1:2]:
        what = f"gh {args[0]} {args[1]}" if args[1] in GH_WRITES else None
    elif program == "py-check" and "--no-fix" not in args:
        what = "py-check without --no-fix"
    elif (
        program == "pr-flow"
        and args
        and args[0] not in {"paths", "issue", "-h", "--help"}
    ):
        what = f"pr-flow {args[0]}"
    elif program in SHELLS:
        for i, token in enumerate(args):
            if token.lower() in SHELL_COMMAND_FLAGS:
                return blocked(" ".join(args[i + 1 :]))
    return what and MESSAGE.format(what=what)


def blocked(command: str) -> str | None:
    """Return a block message when the command changes history, an issue or a PR."""
    # Bash escapes spaces while PowerShell uses literal path separators.
    # Tool events can omit the shell, so deny a write under either reading.
    escapes = ("\\", "") if "\\" in command else ("\\",)
    messages = (
        _blocked_segment(segment)
        for escape in escapes
        for segment in _segments(command, escape)
    )
    return next((message for message in messages if message), None)


def main() -> int:
    """Read the PreToolUse payload from stdin; exit 2 (block) with a message."""
    # Explicit UTF-8: sys.stdin/stderr use the locale (cp1252 on Windows).
    data = json.loads(sys.stdin.buffer.read().decode("utf-8", errors="replace"))
    if data.get("agent_type") not in READ_ONLY:
        return 0
    message = blocked((data.get("tool_input") or {}).get("command", ""))
    if message:
        sys.stderr.buffer.write((message + "\n").encode("utf-8"))
        sys.stderr.buffer.flush()
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
