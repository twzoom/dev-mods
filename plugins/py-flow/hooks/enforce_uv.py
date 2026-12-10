"""PreToolUse hook: block bare pip/python/pytest/ruff shell commands; point Claude at uv.

Best-effort guard against habit, not against deliberate evasion: it splits on shell
separators without honoring quotes, so quoted text that looks like a command (e.g. a
commit message "fix; pytest passes") is blocked too.
"""

import json
import re
import sys
from pathlib import PurePath

# Tools that must always go through `uv run`.
BARE = {"pytest", "ruff", "pyrefly", "mutmut", "prek"}
# python, python3, python3.14, pythonw, py, pyw, pip, pip3, pip3.14, ...
VERSIONED = re.compile(r"(?:python|py|pip)(?:\d+(?:\.\d+)*)?w?")
# Prefixes that run the next word as a program; their own -flags are skipped too.
WRAPPERS = {
    "&",  # PowerShell call operator
    "!",
    "command",
    "env",
    "exec",
    "nohup",
    "start-process",
    "sudo",
    "time",
    "xargs",
}
# Shells whose command-string argument is checked recursively.
SHELLS = {"bash", "sh", "zsh", "powershell", "pwsh", "cmd"}
SHELL_COMMAND_FLAGS = {"-c", "-command", "/c", "/k"}
# `uv run` / `uvx` options that take a separate value (so the value is not the program).
UV_VALUE_OPTIONS = {
    "--directory",
    "--env-file",
    "--extra",
    "--from",
    "--group",
    "--index",
    "--package",
    "--project",
    "--python",
    "--with",
    "--with-editable",
    "--with-requirements",
    "-p",
}
PIP = re.compile(r"pip(?:\d+(?:\.\d+)*)?")
UV_PIP_MESSAGE = (
    "Blocked: pip through uv bypasses pyproject.toml and uv.lock. "
    "Use 'uv add' / 'uv remove' instead."
)
# Statement separators, plus grouping/substitution: ( ) $( ) ` { }
SEPARATORS = re.compile(r"&&|\|\||[;|\n()`{}]")
QUOTES = "'\""


def _program(token: str) -> str:
    """Normalize a program token: drop any directory and a trailing .exe (Windows)."""
    name = PurePath(token.replace("\\", "/")).name.lower()
    return name.removesuffix(".exe")


def _strip_prefixes(tokens: list[str]) -> list[str]:
    """Drop leading VAR=value assignments, wrappers and wrapper flags."""
    i = 0
    wrapped = False
    while i < len(tokens):
        token = tokens[i]
        if _program(token) in WRAPPERS:
            wrapped = True
        elif not (token.startswith("-") and wrapped) and "=" not in token:
            break
        i += 1
    return tokens[i:]


def _uv_runs_pip(args: list[str]) -> bool:
    """Whether `uv run <args>` / `uvx <args>` runs pip (directly or as `-m pip`)."""
    i = 0
    while i < len(args) and args[i].startswith("-"):
        if args[i] in {"-m", "--module"}:
            return args[i + 1 : i + 2] == ["pip"]
        i += 2 if args[i] in UV_VALUE_OPTIONS else 1
    if i >= len(args):
        return False
    program = _program(args[i])
    if PIP.fullmatch(program):
        return True
    rest = args[i + 1 :]
    return bool(VERSIONED.fullmatch(program)) and any(
        rest[j : j + 2] == ["-m", "pip"] for j in range(len(rest))
    )


def _uv_pip_args(tokens: list[str]) -> list[str] | None:
    """Arguments after `uv run` / `uv tool run` / `uvx`, or None for other commands."""
    program = _program(tokens[0])
    if program == "uvx":
        return tokens[1:]
    if program != "uv":
        return None
    if tokens[1:2] == ["run"]:
        return tokens[2:]
    if tokens[1:3] == ["tool", "run"]:
        return tokens[3:]
    return None


def _check_segment(segment: str) -> str | None:
    tokens = [t.strip(QUOTES) for t in segment.split()]
    tokens = _strip_prefixes([t for t in tokens if t])
    if not tokens:
        return None
    program = _program(tokens[0])
    if program == "uv" and tokens[1:2] == ["pip"]:
        return "Blocked: 'uv pip'. Use 'uv add' / 'uv remove' instead."
    uv_args = _uv_pip_args(tokens)
    if uv_args is not None and _uv_runs_pip(uv_args):
        return UV_PIP_MESSAGE
    if program in BARE or VERSIONED.fullmatch(program):
        return (
            f"Blocked: bare '{tokens[0]}'. Use uv instead "
            "('uv run <tool>', 'uv add' / 'uv remove' for packages). Quoted or heredoc "
            "text with a tool name after a separator is blocked too: write that text to "
            "a file first (a commit message: 'git commit -F <file>')."
        )
    if program in SHELLS:
        for i, token in enumerate(tokens[1:], start=1):
            if token.lower() in SHELL_COMMAND_FLAGS:
                return blocked(" ".join(tokens[i + 1 :]))
    return None


def blocked(command: str) -> str | None:
    """Return a block message if any segment of the command runs a bare tool."""
    for segment in SEPARATORS.split(command):
        message = _check_segment(segment)
        if message:
            return message
    return None


def main() -> int:
    """Read the PreToolUse payload from stdin; exit 2 (block) with a message."""
    # Explicit UTF-8: sys.stdin/stderr use the locale (cp1252 on Windows).
    data = json.loads(sys.stdin.buffer.read().decode("utf-8", errors="replace"))
    message = blocked(data.get("tool_input", {}).get("command", ""))
    if message:
        sys.stderr.buffer.write((message + "\n").encode("utf-8"))
        sys.stderr.buffer.flush()
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
