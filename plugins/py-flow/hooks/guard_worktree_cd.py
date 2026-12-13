"""PreToolUse hook: keep the main session's shell out of issue worktrees.

Windows cannot delete a folder a shell sits in, so a main-session shell parked in
an issue worktree blocks removing that worktree. This hook blocks (exit 2):

- a command that changes directory (`cd`, `pushd`, `chdir`, `Set-Location`,
  `Push-Location`, `sl`) into a worktree;
- any command run while the payload `cwd` is already inside a worktree, unless it first
  moves out (its first segment is a directory change to a place outside every worktree).

Subagents (payload `agent_id` set) are never blocked: their shell cwd resets after every
call. Best-effort like `enforce_uv.py`: paths are resolved
lexically against the payload `cwd` (no filesystem access), segments are split on shell
separators without honoring quotes, so quoted paths with spaces or parentheses are not
handled (the repo path has none), and variables or scripts evade it.
"""

import json
import re
import sys
from pathlib import Path, PurePath

CD_COMMANDS = {"cd", "pushd", "chdir", "set-location", "push-location", "sl"}
# Flags skipped before the target (cd's /d, Set-Location -Path, ...).
CD_FLAGS = {"/d", "-path", "-literalpath", "-p", "-l"}
SHELLS = {"bash", "sh", "zsh", "powershell", "pwsh", "cmd"}
SHELL_COMMAND_FLAGS = {"-c", "-command", "/c", "/k"}
SEPARATORS = re.compile(r"&&|\|\||[;|\n()`{}]")
QUOTES = "'\""
GIT_BASH_DRIVE = re.compile(r"^/([a-zA-Z])(?:/|$)")
DRIVE = re.compile(r"^[a-zA-Z]:/")
HOME = "~"
MESSAGE = (
    "Blocked: {why}. Windows cannot delete a worktree a shell sits in, so the main "
    "session must not cd into .claude/worktrees/ or .agents/worktrees/. Use 'git -C <worktree> ...', "
    "'uv --directory <worktree> ...' or absolute file paths instead, "
    "and 'cd' back to the main checkout if the shell is already inside a worktree."
)

# One command segment: (is a directory change, its target or None if absent).
Event = tuple[bool, str | None]


def _program(token: str) -> str:
    """Normalize a program token: drop any directory and a trailing .exe."""
    name = PurePath(token.replace("\\", "/")).name.lower()
    return name.removesuffix(".exe")


def _is_absolute(path: str) -> bool:
    return path.startswith("/") or bool(DRIVE.match(path))


def _git_bash_to_drive(path: str) -> str:
    match = GIT_BASH_DRIVE.match(path)
    if match:
        return f"{match.group(1).upper()}:/{path[match.end() :]}"
    return path


def resolve(target: str, cwd: str) -> str | None:
    """Lexically resolve a cd target against cwd; None when it cannot be known."""
    target = _git_bash_to_drive(target.strip(QUOTES).replace("\\", "/"))
    if not target or target == "-" or "$" in target or "%" in target:
        return None
    if target == HOME or target.startswith(HOME + "/"):
        return HOME
    joined = target if _is_absolute(target) else f"{cwd.replace('\\', '/')}/{target}"
    joined = _git_bash_to_drive(joined)
    if DRIVE.match(joined):
        prefix = joined[:3]
    else:
        prefix = "/" if joined.startswith("/") else ""
    parts: list[str] = []
    for part in joined[len(prefix) :].split("/"):
        if part == "..":
            if parts:
                parts.pop()
        elif part not in {"", "."}:
            parts.append(part)
    return prefix + "/".join(parts)


def in_worktree(path: str | None) -> bool:
    """Whether the path has the components .claude/worktrees/<name> (any case)."""
    if path is None:
        return False
    parts = [p.lower() for p in path.replace("\\", "/").split("/") if p]
    return any(
        parts[i] in {".claude", ".agents"} and parts[i + 1] == "worktrees"
        for i in range(len(parts) - 2)
    )


def _segment_events(segment: str) -> list[Event]:
    tokens = [t for t in (t.strip(QUOTES) for t in segment.split()) if t]
    if not tokens:
        return []
    program = _program(tokens[0])
    if program in CD_COMMANDS:
        args = [t for t in tokens[1:] if t.lower() not in CD_FLAGS]
        return [(True, args[0] if args else None)]
    if program in SHELLS:
        for i, token in enumerate(tokens[1:], start=1):
            if token.lower() in SHELL_COMMAND_FLAGS:
                return events(" ".join(tokens[i + 1 :]))
    return [(False, None)]


def events(command: str) -> list[Event]:
    """Return the command's segments in order, with `bash -c` / `-Command` bodies expanded."""
    result: list[Event] = []
    for segment in SEPARATORS.split(command):
        result.extend(_segment_events(segment))
    return result


def blocked(command: str, cwd: str) -> str | None:
    """Return a block message for a cd into a worktree or a command run inside one."""
    cwd = cwd.replace("\\", "/")
    parsed = events(command)
    running = cwd
    left = False
    for index, (is_cd, target) in enumerate(parsed):
        if not is_cd:
            continue
        resolved = resolve(target, running) if target is not None else None
        if in_worktree(resolved):
            return MESSAGE.format(why=f"'cd {target}' enters a worktree")
        if index == 0 and resolved is not None:
            left = True
        # Unresolvable change: later relative targets fall back to the payload cwd.
        running = resolved if resolved is not None else cwd
    if parsed and in_worktree(cwd) and not left:
        return MESSAGE.format(why=f"the shell is inside a worktree ({cwd})")
    return None


def main() -> int:
    """Read the PreToolUse payload from stdin; exit 2 (block) with a message."""
    # Explicit UTF-8: sys.stdin/stderr use the locale (cp1252 on Windows).
    data = json.loads(sys.stdin.buffer.read().decode("utf-8", errors="replace"))
    agent_id = data.get("agent_id")
    if isinstance(agent_id, str) and agent_id:
        return 0
    command = (data.get("tool_input") or {}).get("command", "")
    if not command:
        return 0
    message = blocked(command, data.get("cwd") or str(Path.cwd()))
    if message:
        sys.stderr.buffer.write((message + "\n").encode("utf-8"))
        sys.stderr.buffer.flush()
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
