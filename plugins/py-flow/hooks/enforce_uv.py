"""PreToolUse guard: prefix simple Python commands with uv and reject unsafe forms."""

import json
import re
import sys

from shell_words import nested, program, segments, strip_prefixes

# Tools that must always go through `uv run`.
BARE = {"pytest", "ruff", "pyrefly", "mutmut", "prek"}
# python, python3, python3.14, pythonw, py, pyw, pip, pip3, pip3.14, ...
VERSIONED = re.compile(r"(?:python|py|pip)(?:\d+(?:\.\d+)*)?w?")
# `uv run` / `uvx` options that take a separate value (so the value is not the program).
UV_VALUE_OPTIONS = {
    "--cache-dir",
    "--config-file",
    "--color",
    "--allow-insecure-host",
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
PYTHON = re.compile(r"python(?:\d+(?:\.\d+)*)?", re.IGNORECASE)


def _uv_runs_pip(args: list[str]) -> bool:
    """Whether `uv run <args>` / `uvx <args>` runs pip (directly or as `-m pip`)."""
    i = 0
    while i < len(args) and args[i].startswith("-"):
        if args[i] in {"-m", "--module"}:
            return args[i + 1 : i + 2] == ["pip"]
        i += 2 if args[i] in UV_VALUE_OPTIONS else 1
    if i >= len(args):
        return False
    name = program(args[i])
    if PIP.fullmatch(name):
        return True
    rest = args[i + 1 :]
    return bool(VERSIONED.fullmatch(name)) and any(
        re.fullmatch(r"-[a-zA-Z]*mpip", arg)
        or (re.fullmatch(r"-[a-zA-Z]*m", arg) and rest[j + 1 : j + 2] == ["pip"])
        for j, arg in enumerate(rest)
    )


def _uv_pip_args(tokens: list[str]) -> list[str] | None:
    """Arguments after `uv run` / `uv tool run` / `uvx`, or None for other commands."""
    name = program(tokens[0])
    if name == "uvx":
        return tokens[1:]
    if name != "uv":
        return None
    if tokens[1:2] == ["run"]:
        return tokens[2:]
    if tokens[1:3] == ["tool", "run"]:
        return tokens[3:]
    return None


def _uv_subcommand(tokens: list[str]) -> list[str]:
    i = 1
    while i < len(tokens) and tokens[i].startswith("-"):
        i += 2 if tokens[i] in UV_VALUE_OPTIONS else 1
    return [tokens[0], *tokens[i:]]


def _check_segment(tokens: list[str]) -> str | None:
    tokens = strip_prefixes(tokens)
    if not tokens:
        return None
    name = program(tokens[0])
    if name == "uv":
        tokens = _uv_subcommand(tokens)
    if name == "uv" and tokens[1:2] == ["pip"]:
        return "Blocked: 'uv pip'. Use 'uv add' / 'uv remove' instead."
    uv_args = _uv_pip_args(tokens)
    if uv_args is not None and _uv_runs_pip(uv_args):
        return UV_PIP_MESSAGE
    if name in BARE or VERSIONED.fullmatch(name):
        return (
            f"Blocked: bare '{tokens[0]}'. Use uv instead "
            "('uv run <tool>', 'uv add' / 'uv remove' for packages)."
        )
    inner = nested(tokens)
    return None if inner is None else blocked(inner)


def blocked(command: str) -> str | None:
    """Return a block message if any segment of the command runs a bare tool."""
    for segment in segments(command)[0]:
        message = _check_segment(segment)
        if message:
            return message
    return None


def _rewrite(data: dict[str, object], command: str) -> bool:
    """Recognize Codex by its turn id and Claude by its permission mode."""
    tool = data.get("tool_name")
    codex = tool == "Bash" and bool(data.get("turn_id"))
    if not codex and not (
        tool in {"Bash", "PowerShell"} and data.get("permission_mode")
    ):
        return False
    parts, simple = segments(command)
    first = command.split(maxsplit=1)[0].lower()
    if not simple or not (first in BARE or PYTHON.fullmatch(first)):
        return False
    if _uv_runs_pip(parts[0]):
        return False
    inputs = data["tool_input"]
    if not isinstance(inputs, dict):
        return False
    output = {
        "hookEventName": "PreToolUse",
        "updatedInput": {**inputs, "command": "uv run " + command},
    }
    if codex:
        output["permissionDecision"] = "allow"
    json.dump({"hookSpecificOutput": output}, sys.stdout)
    return True


def main() -> int:
    """Read the PreToolUse payload from stdin; exit 2 (block) with a message."""
    # Explicit UTF-8: sys.stdin/stderr use the locale (cp1252 on Windows).
    data = json.loads(sys.stdin.buffer.read().decode("utf-8", errors="replace"))
    command = data.get("tool_input", {}).get("command", "")
    message = blocked(command)
    if message and not _rewrite(data, command):
        sys.stderr.buffer.write((message + "\n").encode("utf-8"))
        sys.stderr.buffer.flush()
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
