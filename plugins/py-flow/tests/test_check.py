"""Tests for the check command (git and the tools are stubbed)."""

import importlib.util
import shutil
import sys
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable

SCRIPT = Path(__file__).parents[1] / "scripts" / "check.py"
PROJECT_CONFIG = Path(__file__).parent / "fixtures" / "workflow.toml"
_spec = importlib.util.spec_from_file_location("check", SCRIPT)
assert _spec is not None
assert _spec.loader is not None
check = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(check)

SRC = "src/sample_app"


@pytest.fixture(autouse=True)
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Make `tmp_path` the sample project: its name and its workflow settings.

    No program is found on the machine, so the commands' words stay as configured.
    """
    monkeypatch.setattr(shutil, "which", lambda *_args, **_kwargs: None)
    _tree(
        tmp_path,
        {
            "pyproject.toml": '[project]\nname = "sample-app"\n',
            ".claude/workflow.toml": PROJECT_CONFIG.read_text(encoding="utf-8"),
        },
    )


def _tree(root: Path, files: dict[str, str]) -> None:
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")


def _selected(root: Path, *changed: str) -> list[str]:
    return [path.as_posix() for path in check.select_tests(root, changed).tests]


def test_select_maps_module_to_tests(tmp_path: Path) -> None:
    _tree(
        tmp_path,
        {
            f"{SRC}/report/render.py": "",
            "tests/report/test_render.py": "",
            "tests/report/test_render_long.py": "",
            "tests/report/test_sheet.py": "",
            "tests/store/test_render.py": "",
        },
    )
    assert _selected(tmp_path, f"{SRC}/report/render.py") == [
        "tests/report/test_render.py",
        "tests/report/test_render_long.py",
    ]


def test_select_nested_package(tmp_path: Path) -> None:
    _tree(
        tmp_path,
        {
            "tests/importers/test_vendor_text.py": "",
            "tests/importers/test_vendor_file.py": "",
            "tests/importers/test_importers.py": "",
            "tests/ui/test_screens_pages.py": "",
        },
    )
    assert _selected(tmp_path, f"{SRC}/importers/vendor/text.py") == [
        "tests/importers/test_vendor_text.py"
    ]
    assert _selected(tmp_path, f"{SRC}/importers/vendor/__init__.py") == [
        "tests/importers/test_vendor_file.py",
        "tests/importers/test_vendor_text.py",
    ]
    assert _selected(tmp_path, f"{SRC}/importers/__init__.py") == [
        "tests/importers/test_importers.py"
    ]
    assert _selected(tmp_path, f"{SRC}/ui/screens/pages.py") == [
        "tests/ui/test_screens_pages.py"
    ]


def test_select_scripts_and_hooks(tmp_path: Path) -> None:
    _tree(
        tmp_path,
        {
            "tests/scripts/test_fetch_items.py": "",
            "tests/hooks/test_pr_flow.py": "",
            "tests/hooks/test_pr_flow_merge.py": "",
            "tests/hooks/test_enforce_uv.py": "",
            "tests/hooks/test_statusline.py": "",
        },
    )
    assert _selected(tmp_path, "scripts/fetch_items.py") == [
        "tests/scripts/test_fetch_items.py"
    ]
    assert _selected(tmp_path, ".claude/scripts/pr_flow.py") == [
        "tests/hooks/test_pr_flow.py",
        "tests/hooks/test_pr_flow_merge.py",
    ]
    assert _selected(
        tmp_path, ".claude/hooks/enforce_uv.py", ".claude/statusline.py"
    ) == ["tests/hooks/test_enforce_uv.py", "tests/hooks/test_statusline.py"]


def test_select_changed_tests(tmp_path: Path) -> None:
    _tree(tmp_path, {"tests/store/test_b.py": "", "tests/store/test_a.py": ""})
    changed = ["tests/store/test_b.py", "tests/store/test_a.py"]
    assert _selected(tmp_path, *changed, *changed, "tests/store/test_gone.py") == [
        "tests/store/test_a.py",
        "tests/store/test_b.py",
    ]
    assert check.select_tests(tmp_path, ["tests/store/test_gone.py"]).untested == []


def test_select_importers_of_changed_module(tmp_path: Path) -> None:
    _tree(
        tmp_path,
        {
            "tests/a/test_plain.py": "import sample_app.domain.items\n",
            "tests/a/test_from.py": ("from sample_app.domain.items import Item\n"),
            "tests/a/test_name.py": "from sample_app.domain import items\n",
            "tests/a/test_other.py": ("from sample_app.domain import flags\n"),
            "tests/a/test_script.py": "from scripts import fetch_items\n",
            "tests/a/test_helper.py": "from tests.factories import item\n",
            "tests/a/test_report.py": "from tests.report import report_checks\n",
        },
    )
    assert _selected(tmp_path, f"{SRC}/domain/items.py") == [
        "tests/a/test_from.py",
        "tests/a/test_name.py",
        "tests/a/test_plain.py",
    ]
    assert _selected(tmp_path, "scripts/fetch_items.py") == ["tests/a/test_script.py"]
    assert _selected(tmp_path, "tests/factories.py") == ["tests/a/test_helper.py"]
    assert _selected(tmp_path, "tests/report/report_checks.py") == [
        "tests/a/test_report.py"
    ]


def test_select_importers_with_parenthesized_import(tmp_path: Path) -> None:
    text = (
        "def test_x() -> None:\n"
        "    from sample_app.domain import (\n"
        "        flags,\n"
        "        items,\n"
        "    )\n"
    )
    _tree(tmp_path, {"tests/a/test_multi.py": text})
    assert _selected(tmp_path, f"{SRC}/domain/items.py") == ["tests/a/test_multi.py"]


def test_select_through_helpers(tmp_path: Path) -> None:
    _tree(
        tmp_path,
        {
            "tests/item_helpers.py": "from sample_app.domain import items\n",
            "tests/chain_helpers.py": "import tests.item_helpers\n",
            "tests/a/test_direct.py": "from tests.item_helpers import item\n",
            "tests/a/test_chained.py": "from tests import chain_helpers\n",
            "tests/a/test_other.py": "import tests.other_helpers\n",
        },
    )
    expected = ["tests/a/test_chained.py", "tests/a/test_direct.py"]
    assert _selected(tmp_path, f"{SRC}/domain/items.py") == expected
    assert _selected(tmp_path, "tests/item_helpers.py") == expected
    assert _selected(tmp_path, "tests/chain_helpers.py") == ["tests/a/test_chained.py"]


def test_select_through_cyclic_helpers(tmp_path: Path) -> None:
    _tree(
        tmp_path,
        {
            "tests/one.py": "import tests.two\nimport sample_app.items\n",
            "tests/two.py": "import tests.one\n",
            "tests/test_two.py": "import tests.two\n",
        },
    )
    for changed in (f"{SRC}/items.py", "tests/one.py", "tests/two.py"):
        assert _selected(tmp_path, changed) == ["tests/test_two.py"]


def test_select_through_relative_imports(tmp_path: Path) -> None:
    _tree(
        tmp_path,
        {
            "tests/__init__.py": "",
            "tests/ui/__init__.py": "",
            "tests/ui/pages.py": "from ..factories import item\n",
            "tests/factories.py": "import sample_app.items\n",
            "tests/ui/test_a.py": "from . import pages\n",
            "tests/test_b.py": "from .ui.pages import page\n",
            "tests/test_c.py": "from . import other\n",
        },
    )
    assert _selected(tmp_path, f"{SRC}/items.py") == [
        "tests/test_b.py",
        "tests/ui/test_a.py",
    ]


def test_select_helpers_imported_from_their_folder(tmp_path: Path) -> None:
    """Without `__init__.py`, pytest puts a test's folder on the path."""
    _testpaths(tmp_path, '["a/tests", "b/tests"]')
    _tree(
        tmp_path,
        {
            "a/tests/helpers.py": "import sample_app.items\n",
            "a/tests/test_a.py": "import helpers\n",
            "b/tests/helpers.py": "",
            "b/tests/test_b.py": "import helpers\n",
        },
    )
    assert _selected(tmp_path, f"{SRC}/items.py") == ["a/tests/test_a.py"]
    assert _selected(tmp_path, "b/tests/helpers.py") == ["b/tests/test_b.py"]
    (tmp_path / "b/tests/helpers.py").unlink()
    assert _selected(tmp_path, "b/tests/helpers.py") == ["b/tests/test_b.py"]


def test_select_helpers_in_namespace_subfolder(tmp_path: Path) -> None:
    _tree(
        tmp_path,
        {
            "tests/helpers/db.py": "from sample_app import items\n",
            "tests/test_a.py": "from helpers.db import items\n",
        },
    )
    assert _selected(tmp_path, f"{SRC}/items.py") == ["tests/test_a.py"]
    assert _selected(tmp_path, "tests/helpers/db.py") == ["tests/test_a.py"]


def test_select_importers_of_deleted_helper_package(tmp_path: Path) -> None:
    _tree(tmp_path, {"tests/test_a.py": "import helpers\n"})
    assert _selected(tmp_path, "tests/helpers/__init__.py") == ["tests/test_a.py"]


def test_select_through_helpers_inside_the_package(tmp_path: Path) -> None:
    folder = f"{SRC}/tests"
    _testpaths(tmp_path, f'["{folder}"]')
    _tree(
        tmp_path,
        {
            f"{folder}/helpers.py": "from sample_app import items\n",
            f"{folder}/test_a.py": "from sample_app.tests.helpers import items\n",
        },
    )
    expected = [f"{folder}/test_a.py"]
    assert _selected(tmp_path, f"{SRC}/items.py") == expected
    assert _selected(tmp_path, f"{folder}/helpers.py") == expected


def test_select_root_tests_through_helpers_inside_the_package(tmp_path: Path) -> None:
    folder = f"{SRC}/testing"
    _testpaths(tmp_path, f'["tests", "{folder}"]')
    _tree(
        tmp_path,
        {
            f"{folder}/fakes.py": "from sample_app import items\n",
            "tests/test_x.py": "from sample_app.testing.fakes import items\n",
        },
    )
    assert _selected(tmp_path, f"{folder}/fakes.py") == ["tests/test_x.py"]
    assert _selected(tmp_path, f"{SRC}/items.py") == ["tests/test_x.py"]


def test_select_does_not_follow_conftest_or_sources(tmp_path: Path) -> None:
    _testpaths(tmp_path, '["."]')
    _tree(
        tmp_path,
        {
            "tests/conftest.py": "import sample_app.items\n",
            "tests/test_a.py": "",
            f"{SRC}/report.py": "import sample_app.items\n",
            "scripts/fetch.py": "import sample_app.items\n",
            "tests/test_report.py": "import sample_app.report\nimport scripts.fetch\n",
        },
    )
    assert _selected(tmp_path, f"{SRC}/items.py") == []


def test_select_conftest_folder(tmp_path: Path) -> None:
    _tree(
        tmp_path,
        {
            "tests/ui/conftest.py": "",
            "tests/ui/test_a.py": "",
            "tests/ui/sub/test_b.py": "",
            "tests/store/test_c.py": "",
        },
    )
    assert _selected(tmp_path, "tests/ui/conftest.py") == [
        "tests/ui/sub/test_b.py",
        "tests/ui/test_a.py",
    ]


def test_select_deleted_module_still_selects_tests(tmp_path: Path) -> None:
    _tree(
        tmp_path,
        {
            "tests/domain/test_gone.py": "",
            "tests/a/test_user.py": "import sample_app.domain.gone\n",
        },
    )
    assert _selected(tmp_path, f"{SRC}/domain/gone.py") == [
        "tests/a/test_user.py",
        "tests/domain/test_gone.py",
    ]


def test_select_asset_folder_runs_the_theme_tests(tmp_path: Path) -> None:
    """A deleted art file too: the selection only looks at its path."""
    _tree(tmp_path, {"tests/ui/test_theme.py": ""})
    art = f"{SRC}/domain/assets/logo.svg"
    assert _selected(tmp_path, art) == ["tests/ui/test_theme.py"]


def test_select_reports_files_without_tests(tmp_path: Path) -> None:
    _tree(tmp_path, {"tests/domain/test_items.py": ""})
    untested = [
        f"{SRC}/report/templates/sheet.html",
        f"{SRC}/store/migrations/script.py.mako",
        f"{SRC}/ui/screens/x.py",
    ]
    changed = [*untested, f"{SRC}/domain/items.py", "docs/README.md"]
    selection = check.select_tests(tmp_path, changed)
    assert [path.as_posix() for path in selection.untested] == untested


def _pytest_config(root: Path, text: str) -> None:
    _tree(root, {"pyproject.toml": f'[project]\nname = "sample-app"\n{text}'})


def _testpaths(root: Path, value: str) -> None:
    _pytest_config(root, f"[tool.pytest.ini_options]\ntestpaths = {value}\n")


def test_select_in_configured_testpaths(tmp_path: Path) -> None:
    _testpaths(tmp_path, '["pkgs/a/tests", "setup/tests"]')
    _tree(
        tmp_path,
        {
            "pkgs/a/tests/conftest.py": "",
            "pkgs/a/tests/test_one.py": "",
            "pkgs/a/tests/test_user.py": "import sample_app.items\n",
            "setup/tests/test_two.py": "",
            "other/tests/test_three.py": "",
        },
    )
    assert _selected(
        tmp_path, "pkgs/a/tests/test_one.py", "setup/tests/test_two.py"
    ) == [
        "pkgs/a/tests/test_one.py",
        "setup/tests/test_two.py",
    ]
    assert _selected(tmp_path, f"{SRC}/items.py") == ["pkgs/a/tests/test_user.py"]
    assert _selected(tmp_path, "pkgs/a/tests/conftest.py") == [
        "pkgs/a/tests/test_one.py",
        "pkgs/a/tests/test_user.py",
    ]
    assert _selected(tmp_path, "other/tests/test_three.py") == []
    gone = check.select_tests(tmp_path, ["setup/tests/test_gone.py"])
    assert gone == ([], [])


@pytest.mark.parametrize(
    "config",
    [
        '[tool.pytest.ini_options]\ntestpaths = ["a/tests", "b/tests/"]\n',
        "[tool.pytest.ini_options]\ntestpaths = \"./a/tests 'b/tests'\"\n",
        '[tool.pytest]\ntestpaths = ["a/tests", "b/tests"]\n',
    ],
)
def test_testpaths_forms(tmp_path: Path, config: str) -> None:
    _pytest_config(tmp_path, config)
    changed = ["a/tests/test_a.py", "b/tests/test_b.py"]
    _tree(tmp_path, dict.fromkeys(changed, ""))
    assert _selected(tmp_path, *changed) == changed


def test_testpaths_entries(tmp_path: Path) -> None:
    _testpaths(tmp_path, '["pkgs/*/tests", "smoke/test_smoke.py"]')
    changed = ["pkgs/a/tests/sub/test_a.py", "smoke/test_smoke.py"]
    _tree(tmp_path, dict.fromkeys(changed, ""))
    assert _selected(tmp_path, *changed) == changed
    gone = check.select_tests(tmp_path, ["pkgs/gone/tests/test_gone.py"])
    assert gone == ([], [])

    _testpaths(tmp_path, '["."]')
    skipped = ["venv/test_v.py", "build/test_b.py", ".cache/test_c.py", "env/test_e.py"]
    _tree(tmp_path, dict.fromkeys(["conftest.py", "env/pyvenv.cfg", *skipped], ""))
    assert _selected(tmp_path, "conftest.py") == changed


@pytest.mark.parametrize("entry", ["**/tests", "pkg"])
def test_testpaths_skip_what_pytest_skips(tmp_path: Path, entry: str) -> None:
    _testpaths(tmp_path, f'["{entry}"]')
    skipped = [
        ".venv/dep/tests/test_dep.py",
        "pkg/node_modules/x/tests/test_nm.py",
        "pkg/.venv/tests/test_venv.py",
    ]
    kept = "pkg/tests/test_ok.py"
    _tree(tmp_path, dict.fromkeys([*skipped, kept], "import sample_app.items\n"))
    assert _selected(tmp_path, f"{SRC}/items.py") == [kept]


def test_testpaths_with_backslashes(tmp_path: Path) -> None:
    _testpaths(tmp_path, r"['a\tests']")
    gone = check.select_tests(tmp_path, ["a/tests/test_gone.py"])
    assert gone == ([], [])


@pytest.mark.parametrize(
    "config", ["", '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n']
)
def test_testpaths_default(tmp_path: Path, config: str) -> None:
    _pytest_config(tmp_path, config)
    _tree(tmp_path, {"tests/build/test_a.py": "", "other/test_b.py": ""})
    changed = ["tests/build/test_a.py", "other/test_b.py"]
    selection = check.select_tests(tmp_path, changed)
    assert [path.as_posix() for path in selection.tests] == ["tests/build/test_a.py"]
    assert [path.as_posix() for path in selection.untested] == ["other/test_b.py"]


def test_testpaths_keeps_root_tests(tmp_path: Path) -> None:
    _testpaths(tmp_path, '["tests/unit", "other/tests"]')
    _tree(
        tmp_path,
        {
            "tests/integration/test_x.py": "",
            "tests/integration/test_user.py": "import sample_app.items\n",
        },
    )
    assert _selected(tmp_path, "tests/integration/test_x.py", f"{SRC}/items.py") == [
        "tests/integration/test_user.py",
        "tests/integration/test_x.py",
    ]


@pytest.mark.parametrize(
    "config",
    [
        "[tool.pytest.ini_options]\ntestpaths = 3\n",
        "[tool.pytest.ini_options]\ntestpaths = [3]\n",
        '[tool.pytest.ini_options]\ntestpaths = ["/x"]\n',
        '[tool.pytest.ini_options]\ntestpaths = ["C:/x"]\n',
        '[tool.pytest.ini_options]\ntestpaths = "\'x"\n',
        "[tool]\npytest = 3\n",
    ],
)
def test_wrong_testpaths(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], config: str
) -> None:
    _pytest_config(tmp_path, config)
    assert check.main([], git=_git(tmp_path), run=Tools()) == 2
    error = capsys.readouterr().err
    assert error.startswith("check: pyproject.toml: ")
    assert len(error.splitlines()) == 1


def test_select_in_this_repository() -> None:
    changed = [
        "plugins/py-flow/tests/test_plugin_text.py",
        "setup/tests/test_bootstrap.py",
    ]
    assert _selected(Path(__file__).parents[3], *changed) == changed


def _git(
    root: Path, listings: dict[str, list[str]] | None = None
) -> Callable[[Path, list[str]], str]:
    """Stub git; `listings` maps committed/staged/unstaged/untracked to paths."""
    listings = listings or {}

    def git(cwd: Path, args: list[str]) -> str:
        if args[0] == "rev-parse":
            return f"{root.as_posix()}\n"
        if args[0] == "merge-base":
            return "abc123\n"
        if args[0] == "ls-files":
            key = "all" if "--cached" in args else "untracked"
        elif "--cached" in args:
            key = "staged"
        else:
            key = "committed" if "abc123" in args else "unstaged"
        return "".join(f"{path}\0" for path in listings.get(key, []))

    return git


class Tools:
    """Stubbed tool calls: record them and return the configured results."""

    def __init__(self, **results: tuple[int, str]) -> None:
        """Take a (code, output) pair per tool name; others succeed silently."""
        self.results = results
        self.commands: list[list[str]] = []
        self.envs: dict[str, dict[str, str]] = {}

    def __call__(
        self, root: Path, command: list[str], env: dict[str, str]
    ) -> tuple[int, str]:
        """Stand in for `check.run_tool`."""
        self.commands.append(command)
        tool = command[2]
        self.envs[tool] = env
        return check.Result(*self.results.get(tool, (0, "")))

    def command(self, *start: str) -> list[str]:
        """Return the first call of `uv run <start...>`."""
        wanted = ["uv", "run", *start]
        return next(x for x in self.commands if x[: len(wanted)] == wanted)


def _changed_module(root: Path) -> Callable[[Path, list[str]], str]:
    _tree(root, {f"{SRC}/domain/items.py": "", "tests/domain/test_items.py": ""})
    return _git(root, {"unstaged": [f"{SRC}/domain/items.py"]})


def test_changed_files_combines_committed_staged_unstaged_untracked(
    tmp_path: Path,
) -> None:
    _tree(tmp_path, {"a.py": "", "b.py": "", "c.py": "", "d.py": ""})
    stub = _git(
        tmp_path,
        {
            "committed": ["a.py", "old.py"],
            "staged": ["b.py", "a.py"],
            "unstaged": ["c.py"],
            "untracked": ["d.py"],
        },
    )
    calls: list[list[str]] = []

    def git(cwd: Path, args: list[str]) -> str:
        calls.append(args)
        return stub(cwd, args)

    assert check.changed_files(tmp_path, "base", git) == [
        ("a.py", False),
        ("b.py", False),
        ("c.py", False),
        ("d.py", False),
        ("old.py", True),
    ]
    assert calls[0] == ["merge-base", "base", "HEAD"]
    diffs = [args for args in calls if args[0] == "diff"]
    assert len(diffs) == 3
    assert all("--no-renames" in args for args in diffs)
    untracked = next(args for args in calls if args[0] == "ls-files")
    assert "--others" in untracked
    assert "--exclude-standard" in untracked  # ignored files are left out


@pytest.mark.parametrize("count", [5, 6])
def test_selection_parallel_only_above_five_files(tmp_path: Path, count: int) -> None:
    parallel = count > 5
    names = [f"tests/a/test_{number}.py" for number in range(count)]
    _tree(tmp_path, dict.fromkeys(names, ""))
    tools = Tools()
    check.main([], git=_git(tmp_path, {"untracked": names}), run=tools)
    command = tools.command("pytest")
    assert (command[-2:] == ["-n", "auto"]) is parallel
    assert ("-n" in command) is parallel


def test_check_all_ok_prints_summary_only(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    tools = Tools(
        ruff=(0, "All checks passed!"),
        pytest=(0, "....\n4 passed, 2 warnings in 1.20s\n"),
    )
    assert check.main([], git=_changed_module(tmp_path), run=tools) == 0
    assert capsys.readouterr().out.splitlines() == [
        "ruff: ok",
        "pyrefly: ok",
        "unref: ok",
        "typos: ok",
        "tests: 4 passed (1 file)",
        "check: ok",
    ]
    assert tools.command("pytest") == [
        "uv",
        "run",
        "pytest",
        "tests/domain/test_items.py",
        "-m",
        "slow or not slow",
        "-q",
        "--tb=short",
    ]
    assert tools.command("typos")[3:] == [
        "--force-exclude",
        f"{SRC}/domain/items.py",
    ]


def test_check_names_untested_files(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    changed = [f"{SRC}/ui/screens/x.py"]
    _tree(tmp_path, {changed[0]: "x=1\n"})
    assert check.main([], git=_git(tmp_path, {"staged": changed}), run=Tools()) == 0
    out = capsys.readouterr().out
    assert "tests: no tests selected; no tests for: ui/screens/x.py" in out


def test_check_failing_step_exits_nonzero_and_shows_output(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    report = (
        "..F\n=================== FAILURES ===================\n"
        "assert 1 == 2\n1 failed, 2 passed in 0.50s\n"
    )
    tools = Tools(
        pyrefly=(1, "ERROR bad type\nERROR worse type\n INFO 2 errors\n"),
        pytest=(1, report),
    )
    assert check.main([], git=_changed_module(tmp_path), run=tools) == 1
    out = capsys.readouterr().out
    assert "pyrefly: 2 errors\nERROR bad type" in out
    assert "tests: 1 failed, 2 passed (1 file)\n====" in out
    assert "assert 1 == 2" in out
    assert "..F" not in out
    assert out.endswith("check: failed (pyrefly, tests)\n")


def test_check_runs_all_steps_after_a_failure(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    tools = Tools(
        ruff=(1, "ruff says no"),
        pyrefly=(1, "boom"),
        typos=(2, "error: a misspelled word"),
    )
    assert check.main([], git=_changed_module(tmp_path), run=tools) == 1
    assert [command[2] for command in tools.commands] == [
        "ruff",
        "pyrefly",
        "unref",
        "typos",
        "pytest",
    ]
    out = capsys.readouterr().out
    assert "ruff: failed\nruff says no" in out
    assert "pyrefly: failed\nboom" in out
    assert "typos: 1 error\nerror: a misspelled word" in out
    assert out.endswith("check: failed (ruff, pyrefly, typos)\n")


def test_unref_findings_fail(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    report = "src\\a.py:3:5: unused-function 'f'\nsrc/b.py:9:1: unused-class 'B'\n"
    tools = Tools(unref=(1, report))
    assert check.main([], git=_changed_module(tmp_path), run=tools) == 1
    out = capsys.readouterr().out
    assert "unref: 2 findings\nsrc\\a.py:3:5: unused-function 'f'" in out
    assert out.endswith("check: failed (unref)\n")


def test_unref_failure_without_findings(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    report = "error: Failed to spawn: `unref`\n  Caused by: program not found\n"
    tools = Tools(unref=(2, report))
    assert check.main([], git=_changed_module(tmp_path), run=tools) == 1
    assert "unref: failed\nerror: Failed to spawn" in capsys.readouterr().out


@pytest.mark.parametrize("change", ["deleted module", "pyproject.toml"])
def test_unref_runs_without_changed_python(tmp_path: Path, change: str) -> None:
    deleted = change == "deleted module"
    path = f"{SRC}/gone.py" if deleted else change
    tools = Tools()
    check.main([], git=_git(tmp_path, {"unstaged": [path]}), run=tools)
    assert tools.command("unref") == ["uv", "run", "unref"]


@pytest.mark.parametrize("flags", [[], ["--no-fix"]])
def test_check_changed_mode_runs_only_whole_file_rules_and_writes_nothing(
    tmp_path: Path, flags: list[str]
) -> None:
    tools = Tools()
    assert check.main(flags, git=_changed_module(tmp_path), run=tools) == 0
    module = f"{SRC}/domain/items.py"
    assert [x[2:] for x in tools.commands if x[2] == "ruff"] == [
        ["ruff", "check", "--no-fix", "--select", "F401,F821,F841", module],
    ]


def test_check_full_runs_full_suite_with_sample_data(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    tools = Tools(pytest=(0, "3 passed, 1 skipped in 130.00s (0:02:10)\n"))
    assert check.main(["--full"], git=_git(tmp_path), run=tools) == 0
    assert [x[2:] for x in tools.commands[:-1]] == [
        ["ruff", "check", "--fix", "."],
        ["ruff", "format", "."],
        ["pyrefly", "check"],
        ["unref"],
        ["typos", "--force-exclude", "--hidden", "--exclude", ".git"],
        ["pytest", "-m", "slow or not slow", "-q", "--tb=short", "-n", "auto"],
    ]
    assert tools.commands[-1] == WEB
    assert tools.envs["pytest"] == {"SAMPLE_REQUIRE_DATA": "1"}
    assert tools.envs["web"] == {}
    out = capsys.readouterr().out
    assert "tests: 3 passed, 1 skipped\nweb: ok\ncheck: ok" in out


WEB = ["npm", "--prefix", "web", "run", "check"]
TWO_COMMANDS = """
[[check.commands]]
name = "lint"
paths = ["web/", "package.json"]
command = ["npm", "--prefix", "lint", "run", "lint"]

[[check.commands]]
name = "slow"
command = ["npm", "--prefix", "slow", "run", "e2e"]
"""


@pytest.mark.parametrize(
    ("listings", "due"),
    [
        ({"unstaged": ["web/src/app.ts"]}, True),
        ({"untracked": ["package.json"]}, True),
        ({"committed": ["web/gone.ts"]}, True),  # deleted: not in the tree
        ({"unstaged": ["webx/app.ts", "package.json.bak"]}, False),
    ],
)
def test_command_runs_for_its_paths(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    listings: dict[str, list[str]],
    *,
    due: bool,
) -> None:
    (tmp_path / ".claude" / "workflow.toml").write_text(TWO_COMMANDS, encoding="utf-8")
    present = listings.get("unstaged", []) + listings.get("untracked", [])
    _tree(tmp_path, dict.fromkeys(present, ""))
    tools = Tools()
    assert check.main([], git=_git(tmp_path, listings), run=tools) == 0
    tools_run = [x[2] for x in tools.commands]
    assert ("lint" in tools_run) is due
    assert "slow" not in tools_run  # no paths: full runs only
    out = capsys.readouterr().out
    assert ("lint: ok\ncheck: ok" in out) is due
    assert "slow" not in out


def test_full_runs_every_command_in_order(tmp_path: Path) -> None:
    (tmp_path / ".claude" / "workflow.toml").write_text(TWO_COMMANDS, encoding="utf-8")
    tools = Tools()
    assert check.main(["--full"], git=_git(tmp_path), run=tools) == 0
    assert [x[2] for x in tools.commands[-2:]] == ["lint", "slow"]
    assert tools.commands[-1][0] == "npm"


def test_failing_command_fails_the_check(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / ".claude" / "workflow.toml").write_text(TWO_COMMANDS, encoding="utf-8")
    report = "".join(f"web/a.ts:{n}: bad\n" for n in range(1, 61))
    tools = Tools(lint=(1, report))
    assert check.main(["--full"], git=_git(tmp_path), run=tools) == 1
    assert [x[2] for x in tools.commands[-2:]] == ["lint", "slow"]
    out = capsys.readouterr().out
    assert "lint: failed (exit 1)\nweb/a.ts:1: bad\n" in out  # the whole report
    assert "web/a.ts:60: bad\nslow: ok\n" in out
    assert out.endswith("check: failed (lint)\n")


def test_missing_program_is_a_failed_step(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    tools = Tools()

    def run(root: Path, command: list[str], env: dict[str, str]) -> tuple[int, str]:
        if command[0] == "npm":
            message = "[WinError 2] The system cannot\nfind the file specified"
            raise FileNotFoundError(message)
        return tools(root, command, env)

    assert check.main(["--full"], git=_git(tmp_path), run=run) == 1
    out = capsys.readouterr().out
    assert "web: failed (npm: not found)\n[WinError 2] The system cannot find" in out
    assert out.endswith("check: failed (web)\n")


def test_command_step_finds_a_shim(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    shim = str(tmp_path / "bin" / "npm.cmd")
    monkeypatch.setenv("PATH", str(tmp_path / "bin"))
    monkeypatch.setattr(
        shutil,
        "which",
        lambda path, *_a, **_k: shim if Path(path).name == "npm" else None,
    )
    tools = Tools()
    assert check.main(["--full"], git=_git(tmp_path), run=tools) == 0
    assert tools.commands[-1] == [shim, *WEB[1:]]


def test_check_no_changes(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    tools = Tools()
    assert check.main([], git=_git(tmp_path), run=tools) == 0
    assert capsys.readouterr().out == (
        "no changed files since origin/main\ncheck: ok\n"
    )
    assert tools.commands == []


def test_check_pytest_without_failure_section_shows_tail(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    report = "\n".join(f"line {number:02}" for number in range(60))
    tools = Tools(pytest=(4, report))
    assert check.main([], git=_changed_module(tmp_path), run=tools) == 1
    out = capsys.readouterr().out
    assert "tests: failed with exit code 4 (1 file)\nline 20\n" in out
    assert "line 59" in out
    assert "line 19" not in out


def test_run_tool_merges_streams_adds_env_and_strips_codes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SAMPLE_INHERITED", "kept")
    child = r"""
import os, sys
link = '\x1b]8;;file:///x\x1b\\name\x1b]8;;\x1b\\'
print('\x1b[31mERROR\x1b[0m ' + link, flush=True)
print('on stderr', file=sys.stderr, flush=True)
print(os.environ['X'], os.environ['SAMPLE_INHERITED'], flush=True)
sys.stdout.buffer.write(b'bad \xff byte\n')
sys.exit(3)
"""
    result = check.run_tool(tmp_path, [sys.executable, "-c", child], {"X": "1"})
    assert result.code == 3
    assert result.output.splitlines() == [
        "ERROR name",
        "on stderr",
        "1 kept",
        "bad � byte",
    ]


def test_check_git_failure_is_reported(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    def git(cwd: Path, args: list[str]) -> str:
        return check.run_git(tmp_path, ["rev-parse", "--verify", "no-such-ref"])

    assert check.main([], git=git, run=Tools()) == 2
    assert "check: git failed" in capsys.readouterr().err


def test_package_comes_from_the_project_name(tmp_path: Path) -> None:
    (tmp_path / "pyproject.toml").write_text(
        '[project]\nname = "My.Tool-X"\n', encoding="utf-8"
    )
    _tree(tmp_path, {"tests/core/test_engine.py": ""})
    assert _selected(tmp_path, "src/my_tool_x/core/engine.py") == [
        "tests/core/test_engine.py"
    ]
    selection = check.select_tests(tmp_path, [f"{SRC}/core/engine.py"])
    assert selection.untested == [Path(SRC, "core", "engine.py")]


def test_configured_tests_match_folders_and_files_and_skip_missing(
    tmp_path: Path,
) -> None:
    (tmp_path / ".claude" / "workflow.toml").write_text(
        '[check]\ntests = { "assets/" = ["tests/test_a.py", "tests/test_gone.py"], '
        '"logo.svg" = ["tests/test_b.py"] }\n',
        encoding="utf-8",
    )
    _tree(tmp_path, {"tests/test_a.py": "", "tests/test_b.py": ""})
    assert _selected(tmp_path, "assets/deep/x.png") == ["tests/test_a.py"]
    assert _selected(tmp_path, "logo.svg") == ["tests/test_b.py"]
    assert _selected(tmp_path, "logo.svg.bak", "assetsx/y.png") == []


def test_full_suite_without_config_has_no_extra_env(tmp_path: Path) -> None:
    (tmp_path / ".claude" / "workflow.toml").unlink()
    tools = Tools(pytest=(0, "3 passed in 1.00s\n"))
    assert check.main(["--full"], git=_git(tmp_path), run=tools) == 0
    assert tools.envs["pytest"] == {}


@pytest.mark.parametrize(
    "case",
    [
        ("pyproject.toml", "[project]\n", "pyproject.toml: [project].name is missing"),
        ("pyproject.toml", "[project\n", "pyproject.toml: "),
        (
            ".claude/workflow.toml",
            "[check]\ntests = 1\n",
            ".claude/workflow.toml: check.tests: must be a table",
        ),
    ],
)
def test_check_settings_errors_exit_2_with_one_line(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], case: tuple[str, str, str]
) -> None:
    """Before the "no changed files" shortcut, so a bad project always fails."""
    file, text, error = case
    (tmp_path / file).write_text(text, encoding="utf-8")
    tools = Tools()
    assert check.main([], git=_git(tmp_path), run=tools) == 2
    err = capsys.readouterr().err
    assert err.startswith(f"check: {error}")
    assert err.count("\n") == 1
    assert tools.commands == []


def test_check_runs_from_outside_the_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The script and its settings module elsewhere; the project is the cwd's repo."""
    monkeypatch.delenv("CLAUDE_PROJECT_DIR", raising=False)
    tools = tmp_path / "plugin"
    tools.mkdir()
    for script in (SCRIPT, SCRIPT.with_name("workflow_config.py")):
        shutil.copy2(script, tools / script.name)
    repo = tmp_path / "repo"
    (repo / "sub").mkdir(parents=True)
    check.run_git(repo, ["init", "-q"])
    command = [sys.executable, str(tools / "check.py"), "--base", "HEAD"]

    done = check.run_tool(repo / "sub", command, {})
    assert done.code == 2  # no pyproject.toml in the repo yet
    assert done.output.startswith("check: pyproject.toml: ")
    (repo / "pyproject.toml").write_text('[project]\nname = "x"\n', encoding="utf-8")
    check.run_git(repo, ["add", "."])
    user = ["-c", "user.name=t", "-c", "user.email=t@example.com"]
    check.run_git(repo, [*user, "commit", "-qm", "x"])
    done = check.run_tool(repo / "sub", command, {})
    assert (done.code, done.output.splitlines()) == (
        0,
        ["no changed files since HEAD", "check: ok"],
    )


@pytest.mark.parametrize("option", ["-C", "--directory"])
def test_directory_option_checks_that_checkout(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], option: str
) -> None:
    """The main session checks a worktree without `cd` into it."""
    asked: list[Path] = []
    stub = _git(tmp_path)

    def git(cwd: Path, args: list[str]) -> str:
        asked.append(cwd)
        return stub(cwd, args)

    assert check.main([option, str(tmp_path)], git=git, run=Tools()) == 0
    assert asked[0] == tmp_path
    assert "check: ok" in capsys.readouterr().out


def test_directory_option_names_a_missing_folder(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    missing = tmp_path / "gone"

    assert check.main(["-C", str(missing)], run=Tools()) == 2
    assert capsys.readouterr().err == f"check: {missing} is not a folder\n"
