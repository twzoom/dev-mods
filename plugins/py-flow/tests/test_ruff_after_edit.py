"""Tests for the PostToolUse hook: it lints project files only."""

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable

ROOT = Path(__file__).parents[3]
HOOK = Path(__file__).parents[1] / "hooks" / "ruff_after_edit.py"
_spec = importlib.util.spec_from_file_location("ruff_after_edit", HOOK)
assert _spec is not None
assert _spec.loader is not None
ruff_after_edit = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ruff_after_edit)

DIRTY = "x   =  1\n"


def run_hook(file_path: str, cwd: Path = ROOT) -> subprocess.CompletedProcess[bytes]:
    env = {**os.environ, "CLAUDE_PROJECT_DIR": str(ROOT)}
    return subprocess.run(
        [sys.executable, str(HOOK)],
        check=False,
        capture_output=True,
        input=json.dumps({"tool_input": {"file_path": file_path}}).encode("utf-8"),
        env=env,
        cwd=cwd,
    )


def test_file_outside_project_is_skipped(tmp_path: Path) -> None:
    source = tmp_path / "scratch.py"
    source.write_text(DIRTY, encoding="utf-8")
    result = run_hook(str(source))
    assert (result.returncode, result.stdout, result.stderr) == (0, b"", b"")
    assert source.read_text(encoding="utf-8") == DIRTY


def test_file_inside_project_is_linted(project_tmp: Path) -> None:
    source = project_tmp / "dirty.py"
    source.write_text(DIRTY, encoding="utf-8")
    result = run_hook(str(source))
    assert result.returncode == 2
    assert b"INP001" in result.stderr
    assert source.read_text(encoding="utf-8") == "x = 1\n"


def test_unused_import_survives_the_edit(project_tmp: Path) -> None:
    source = project_tmp / "__init__.py"
    text = '"""Doc."""\n\nimport os\n'
    source.write_text(text, encoding="utf-8")
    result = run_hook(str(source))
    assert (result.returncode, result.stderr) == (0, b"")
    assert source.read_text(encoding="utf-8") == text


def test_undefined_name_and_unused_variable_are_not_reported(
    project_tmp: Path,
) -> None:
    source = project_tmp / "__init__.py"
    source.write_text(
        '"""Doc."""\n\n\ndef f() -> int:\n    """Doc."""\n    unused = 1\n    return missing\n',
        encoding="utf-8",
    )
    result = run_hook(str(source))
    assert (result.returncode, result.stderr) == (0, b"")


def test_other_rules_are_still_reported(project_tmp: Path) -> None:
    source = project_tmp / "__init__.py"
    source.write_text('"""Doc."""\n\nprint(1)\n', encoding="utf-8")
    result = run_hook(str(source))
    assert result.returncode == 2
    assert b"T201" in result.stderr


@pytest.mark.parametrize(("ruff_exit", "hook_exit"), [(0, 0), (1, 2), (2, 1)])
def test_only_findings_go_back_to_claude(
    project_tmp: Path,
    monkeypatch: pytest.MonkeyPatch,
    set_stdin: Callable[[str], None],
    ruff_exit: int,
    hook_exit: int,
) -> None:
    source = project_tmp / "__init__.py"
    source.write_text('"""Doc."""\n', encoding="utf-8")
    done = subprocess.CompletedProcess([], ruff_exit, "", "")
    monkeypatch.setattr(ruff_after_edit, "PROJECT_DIR", str(ROOT))
    monkeypatch.setattr(ruff_after_edit, "run_ruff", lambda *_args: done)
    set_stdin(json.dumps({"tool_input": {"file_path": str(source)}}))

    assert ruff_after_edit.main() == hook_exit


def test_plain_ruff_still_flags_whole_file_rules(project_tmp: Path) -> None:
    source = project_tmp / "__init__.py"
    source.write_text(
        '"""Doc."""\n\nimport os\n\n\ndef f() -> int:\n    """Doc."""\n    unused = 1\n    return missing\n',
        encoding="utf-8",
    )
    result = ruff_after_edit.run_ruff(
        "check", "--output-format", "concise", str(source)
    )
    # The gates (check.py, prek) run ruff without the hook's --ignore.
    for code in ("F401", "F821", "F841"):
        assert code in result.stdout


@pytest.mark.skipif(
    os.name != "nt", reason="paths are case-insensitive on Windows only"
)
def test_path_differing_in_case_is_inside_project(
    project_tmp: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(ruff_after_edit, "PROJECT_DIR", str(ROOT))
    source = project_tmp / "dirty.py"
    source.write_text(DIRTY, encoding="utf-8")
    assert ruff_after_edit.in_project(Path(str(source).swapcase()))


def test_relative_path_is_resolved_against_cwd(project_tmp: Path) -> None:
    source = project_tmp / "dirty.py"
    source.write_text(DIRTY, encoding="utf-8")
    result = run_hook("dirty.py", cwd=project_tmp)
    assert result.returncode == 2
    assert source.read_text(encoding="utf-8") == "x = 1\n"


def test_relative_path_from_outside_project_is_skipped(tmp_path: Path) -> None:
    source = tmp_path / "scratch.py"
    source.write_text(DIRTY, encoding="utf-8")
    result = run_hook("scratch.py", cwd=tmp_path)
    assert (result.returncode, result.stderr) == (0, b"")
    assert source.read_text(encoding="utf-8") == DIRTY


def test_in_project_handles_dotdot_and_missing_files(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ruff_after_edit, "PROJECT_DIR", str(ROOT))
    assert ruff_after_edit.in_project(ROOT / "nope" / "missing.py")
    assert not ruff_after_edit.in_project(ROOT / ".." / "elsewhere.py")
    assert not ruff_after_edit.in_project(ROOT.parent / (ROOT.name + "_other") / "a.py")


def test_a_folder_without_a_project_is_left_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, set_stdin: Callable[[str], None]
) -> None:
    source = tmp_path / "loose.py"
    source.write_text(DIRTY, encoding="utf-8")
    monkeypatch.setattr(ruff_after_edit, "PROJECT_DIR", str(tmp_path))
    set_stdin(json.dumps({"tool_input": {"file_path": str(source)}}))

    assert ruff_after_edit.main() == 0
    assert source.read_text(encoding="utf-8") == DIRTY
