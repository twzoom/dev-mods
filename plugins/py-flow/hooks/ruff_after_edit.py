"""PostToolUse hook: ruff-fix and format an edited Python file, report leftover errors.

A draft-time formatter: rules that need the rest of the file (unused import, undefined
name, unused variable) are neither auto-fixed nor reported after a single edit, as the next
planned edit usually resolves them. `py-check` and prek still enforce them. In a folder without a `pyproject.toml`
the hook does nothing: there is no project whose ruff it could run.
"""

import json
import os
import subprocess
import sys
from pathlib import Path

# Run uv in the project root: outside it, `uv run ruff` cannot find ruff.
PROJECT_DIR = os.environ.get("CLAUDE_PROJECT_DIR") or str(Path.cwd())

# Whole-file rules: F401 unused import, F821 undefined name, F841 unused variable.
WHOLE_FILE_RULES = "F401,F821,F841"


def run_ruff(*args: str) -> subprocess.CompletedProcess[str]:
    """Run the project's locked ruff with the given arguments."""
    # Explicit UTF-8: text=True alone uses the locale (cp1252 on Windows), which cannot
    # decode ruff's output for names such as ō or ṣ.
    return subprocess.run(
        ["uv", "run", "ruff", *args],
        check=False,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        cwd=PROJECT_DIR,
    )


def in_project(file_path: Path) -> bool:
    """Whether the file lies inside the project (resolved, case-insensitive on Windows)."""
    try:
        # Relative paths are relative to this hook process's cwd (where
        # Claude Code starts it); resolve() follows symlinks and
        # junctions and tolerates a missing file.
        resolved = os.path.normcase(str(file_path.resolve()))
        root = os.path.normcase(str(Path(PROJECT_DIR).resolve()))
    except OSError:
        return False
    return Path(resolved).is_relative_to(root)


def fix_file(file_path: Path) -> int:
    """Format one project file and report any remaining findings."""
    # Scratch scripts outside the project must not get the project's lint config.
    if (
        file_path.suffix != ".py"
        or not file_path.is_file()
        or not in_project(file_path)
        or not Path(PROJECT_DIR, "pyproject.toml").is_file()
    ):
        return 0
    # Ruff runs in PROJECT_DIR, so a path relative to the session cwd must be made absolute.
    file_path = file_path.resolve()
    # F401 stays unfixed so an import added before its use survives the edit.
    run_ruff(
        "check", "--fix", "--unfixable", WHOLE_FILE_RULES, "--quiet", str(file_path)
    )
    run_ruff("format", "--quiet", str(file_path))
    result = run_ruff(
        "check",
        "--ignore",
        WHOLE_FILE_RULES,
        "--output-format",
        "concise",
        str(file_path),
    )
    if result.returncode == 0:
        return 0
    sys.stderr.buffer.write((result.stdout + result.stderr).encode("utf-8"))
    sys.stderr.buffer.flush()
    # Exit 2 feeds stderr back to Claude so it fixes what --fix could not. Ruff exits 1 for
    # findings; anything else (not installed, a wrong config) only the user is shown.
    return 2 if result.returncode == 1 else 1


def main() -> int:
    """Handle a Claude edit or the surviving destinations of a Codex patch."""
    data = json.loads(sys.stdin.buffer.read().decode("utf-8", errors="replace"))
    inputs = data.get("tool_input") or {}
    if data.get("tool_name") != "apply_patch":
        return fix_file(Path(inputs.get("file_path", "")))

    cwd = Path(data.get("cwd") or Path.cwd())
    paths: set[Path] = set()
    for line in inputs.get("command", "").splitlines():
        if line.startswith(("*** Update File: ", "*** Add File: ", "*** Move to: ")):
            paths.add(cwd / line.partition(": ")[2].strip())
    return max((fix_file(path) for path in sorted(paths)), default=0)


if __name__ == "__main__":
    sys.exit(main())
