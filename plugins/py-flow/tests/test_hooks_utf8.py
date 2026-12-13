"""Both hosts' hooks must handle UTF-8 even under the Windows cp1252 locale."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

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


@pytest.mark.parametrize(
    ("script", "command", "code"),
    [
        ("enforce_uv", "pytest", 2),
        ("enforce_uv", "uv run pytest", 0),
        ("guard_worktree_cd", "cd .agents/worktrees/7", 2),
        ("guard_worktree_cd", "git -C .agents/worktrees/7 status", 0),
        ("guard_reviewer", "git push", 2),
        ("guard_reviewer", "pr-flow paths 7", 0),
    ],
)
def test_codex_shell(script: str, command: str, code: int) -> None:
    payload: dict[str, object] = {
        "tool_name": "Bash",
        "cwd": "/project",
        "tool_input": {"command": command},
    }
    if script == "guard_reviewer":
        payload["agent_type"] = "py_flow_reviewer"
    assert run_hook(HOOKS / f"{script}.py", payload).returncode == code


def test_codex_patch(project_tmp: Path, tmp_path: Path) -> None:
    (project_tmp / "__init__.py").write_text('"""Package."""\n', encoding="utf-8")
    paths = [project_tmp / name for name in ("a.py", "b space.py", "deleted.py")]
    outside = tmp_path / "outside.py"
    for path in [*paths, outside]:
        path.write_text('"""Test."""\nx=1\n', encoding="utf-8")
    patch = f"""*** Begin Patch
*** Add File: a.py
+x=1
+content\f*** Update File: deleted.py
*** Update File: old.py
*** Move to: b space.py
*** Delete File: deleted.py
*** Update File: {outside}
*** End Patch"""
    result = run_hook(
        HOOKS / "ruff_after_edit.py",
        {
            "tool_name": "apply_patch",
            "cwd": str(project_tmp),
            "tool_input": {"command": patch},
        },
    )
    assert result.returncode == 2
    assert b"N999" in result.stderr  # Space in module name, both files still formatted.
    for path in paths[:2]:
        assert "x = 1" in path.read_text(encoding="utf-8")
    for path in (paths[2], outside):
        assert "x=1" in path.read_text(encoding="utf-8")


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
