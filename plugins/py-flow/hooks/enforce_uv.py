"""PreToolUse guard: prefix simple Python commands with uv and reject unsafe forms."""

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
WRAPPER_VALUES = {
    "xargs": {"-n", "-P", "-I", "-L", "-s", "-d", "--max-args", "--max-procs"},
    "sudo": {"-u", "-g", "-h", "--user", "--group", "--host"},
    "env": {"-u", "-C", "--unset", "--chdir"},
    "time": {"-f", "-o", "--format", "--output"},
}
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
LEX = re.compile(
    r"""(?P<doc><<(-?)[ \t]*(['"]?)([\w.-]+)\3)"""
    r"""|(?P<quote>'[^']*'|"(?:\\.|[^"\\])*")"""
    r"""|(?P<sep><<<|[<>;&|\n()`{}])|(?P<space>[ \t\r]+)|\\[ "';|&]|.""",
    re.DOTALL,
)


def _segments(command: str) -> tuple[list[list[str]], bool]:
    """Keep quoted arguments together and skip heredoc bodies after the header."""
    parts: list[list[str]] = [[]]
    word = ""
    simple = True
    docs: list[tuple[str, bool]] = []
    pos = 0
    while pos < len(command) and (match := LEX.match(command, pos)):
        pos = match.end()
        token = match[0]
        if match["sep"] or match["space"]:
            if word:
                parts[-1].append(word)
                word = ""
            if match["sep"]:
                simple = False
                parts.append([])
            if match["sep"] == "\n":
                pos = _skip_docs(command, pos, docs)
                docs.clear()
        elif match["doc"]:
            simple = False
            docs.append((match[4], bool(match[2])))
        elif match["quote"]:
            if nested := _substitutions(token):
                simple = False
                parts[-1:-1] = nested
            word += token[1:-1]
        else:
            word += token
            simple = simple and token not in {"'", '"'}
    if word:
        parts[-1].append(word)
    return parts, simple


def _substitutions(quoted: str) -> list[list[str]]:
    if not quoted.startswith('"'):
        return []
    return [
        segment
        for match in re.finditer(r"\$\((.*?)\)|`([^`]*)`", quoted, re.DOTALL)
        for segment in _segments(match[1] or match[2] or "")[0]
    ]


def _skip_docs(command: str, pos: int, docs: list[tuple[str, bool]]) -> int:
    for marker, indent in docs:
        while pos < len(command):
            end = command.find("\n", pos)
            if end < 0:
                return len(command)
            line = command[pos:end].removesuffix("\r")
            pos = end + 1
            if (line.lstrip("\t") if indent else line) == marker:
                break
    return pos


def _program(token: str) -> str:
    """Normalize a program token: drop any directory and a trailing .exe (Windows)."""
    name = PurePath(token.replace("\\", "/")).name.lower()
    return name.removesuffix(".exe")


def _strip_prefixes(tokens: list[str]) -> list[str]:
    """Drop leading VAR=value assignments, wrappers and wrapper flags."""
    i = 0
    wrapper = ""
    while i < len(tokens):
        token = tokens[i]
        if _program(token) in WRAPPERS:
            wrapper = _program(token)
        elif token in WRAPPER_VALUES.get(wrapper, ()):
            i += 1
        elif not (token.startswith("-") and wrapper) and "=" not in token:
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
        re.fullmatch(r"-[a-zA-Z]*mpip", arg)
        or (re.fullmatch(r"-[a-zA-Z]*m", arg) and rest[j + 1 : j + 2] == ["pip"])
        for j, arg in enumerate(rest)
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


def _uv_subcommand(tokens: list[str]) -> list[str]:
    i = 1
    while i < len(tokens) and tokens[i].startswith("-"):
        i += 2 if tokens[i] in UV_VALUE_OPTIONS else 1
    return [tokens[0], *tokens[i:]]


def _check_segment(tokens: list[str]) -> str | None:
    tokens = _strip_prefixes(tokens)
    if not tokens:
        return None
    program = _program(tokens[0])
    if program == "uv":
        tokens = _uv_subcommand(tokens)
    if program == "uv" and tokens[1:2] == ["pip"]:
        return "Blocked: 'uv pip'. Use 'uv add' / 'uv remove' instead."
    uv_args = _uv_pip_args(tokens)
    if uv_args is not None and _uv_runs_pip(uv_args):
        return UV_PIP_MESSAGE
    if program in BARE or VERSIONED.fullmatch(program):
        return (
            f"Blocked: bare '{tokens[0]}'. Use uv instead "
            "('uv run <tool>', 'uv add' / 'uv remove' for packages)."
        )
    if program in SHELLS:
        for i, token in enumerate(tokens[1:], start=1):
            if token.lower() in SHELL_COMMAND_FLAGS or re.fullmatch("-[a-z]*c", token):
                return blocked(" ".join(tokens[i + 1 :]))
    return None


def blocked(command: str) -> str | None:
    """Return a block message if any segment of the command runs a bare tool."""
    for segment in _segments(command)[0]:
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
    parts, simple = _segments(command)
    program = command.split(maxsplit=1)[0].lower()
    if not simple or not (program in BARE or PYTHON.fullmatch(program)):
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
