"""The Claude hooks must read and write UTF-8 even under the Windows cp1252 locale."""

import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).parents[3]
HOOKS = Path(__file__).parents[1] / "hooks"
STATUSLINE = ROOT / "setup" / "statusline.py"
NAME = "Ōkāsṣ ṣō"


def run_hook(
    script: Path, payload: dict[str, object]
) -> subprocess.CompletedProcess[bytes]:
    """Run a hook as a child process with a legacy (cp1252) locale and a UTF-8 payload."""
    # The decode bug of `text=True` (locale encoding) only reproduces under a real cp1252
    # locale (Windows): PYTHONIOENCODING does not change it, so on Linux CI this covers
    # the stdin/stderr paths only.
    env = {
        **os.environ,
        "PYTHONUTF8": "0",
        "PYTHONIOENCODING": "cp1252",
        "CLAUDE_PROJECT_DIR": str(ROOT),
    }
    return subprocess.run(
        [sys.executable, str(script)],
        check=False,
        capture_output=True,
        input=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        env=env,
        cwd=ROOT,
    )


def test_ruff_hook_reports_non_cp1252_output(project_tmp: Path) -> None:
    source = project_tmp / "nōṣ.py"
    source.write_text("print('ōṣ')\n", encoding="utf-8")
    result = run_hook(
        HOOKS / "ruff_after_edit.py", {"tool_input": {"file_path": str(source)}}
    )
    assert b"Traceback" not in result.stderr
    assert result.returncode == 2
    # The non-cp1252 text comes from the path in ruff's message.
    assert "nōṣ.py" in result.stderr.decode("utf-8")


def test_ruff_hook_accepts_clean_file(project_tmp: Path) -> None:
    (project_tmp / "__init__.py").write_text('"""Package."""\n', encoding="utf-8")
    source = project_tmp / "ok.py"
    source.write_text('"""Ōkāsṣ."""\n', encoding="utf-8")
    result = run_hook(
        HOOKS / "ruff_after_edit.py", {"tool_input": {"file_path": str(source)}}
    )
    assert (result.returncode, result.stderr) == (0, b"")


def test_enforce_uv_blocks_with_non_cp1252_command() -> None:
    result = run_hook(
        HOOKS / "enforce_uv.py", {"tool_input": {"command": f"echo {NAME} && pytest"}}
    )
    assert result.returncode == 2
    assert b"Traceback" not in result.stderr
    assert b"pytest" in result.stderr


def test_enforce_uv_allows_non_cp1252_command() -> None:
    result = run_hook(
        HOOKS / "enforce_uv.py", {"tool_input": {"command": f"echo {NAME}"}}
    )
    assert (result.returncode, result.stderr) == (0, b"")


def test_guard_worktree_cd_blocks_with_non_cp1252_command() -> None:
    result = run_hook(
        HOOKS / "guard_worktree_cd.py",
        {
            "tool_input": {"command": f"echo {NAME}; cd .claude/worktrees/48"},
            "cwd": "C:/dev/x",
        },
    )
    assert result.returncode == 2
    assert b"Traceback" not in result.stderr
    assert b"git -C" in result.stderr


def test_guard_worktree_cd_allows_non_cp1252_command() -> None:
    result = run_hook(
        HOOKS / "guard_worktree_cd.py",
        {"tool_input": {"command": f"echo {NAME}"}, "cwd": "C:/dev/x"},
    )
    assert (result.returncode, result.stderr) == (0, b"")


def test_statusline_reads_non_cp1252_payload() -> None:
    result = run_hook(STATUSLINE, {"model": {"display_name": NAME}})
    assert result.returncode == 0
    assert result.stderr == b""
    assert NAME in result.stdout.decode("utf-8")
