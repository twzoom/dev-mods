"""Check a worktree: unused-name ruff rules, pyrefly, unref, typos and the changed files' tests.

`--full` runs all of ruff (fix, then format) on the whole project instead.
unref (dead code) checks the whole project in both modes. Then come the project's `[[check.commands]]` of
`.claude/workflow.toml`: those whose `paths` hold a changed file, all of them with `--full`. They run as
configured, at the checkout's root, also with `--no-fix`.

    py-check [-C DIR] [--base REF] [--no-fix] [--full]

Works on the git checkout of DIR (default: the current directory). Prints one line per step and the
failing tool's output for failed steps only; exits 1 when a step failed. The changed
files select the tests by name, by import (also through the other modules of the test folders, but not through
`conftest.py`) and by the `[check] tests` of `.claude/workflow.toml`. Test files are
those below `tests/` and pytest's `testpaths`; the package is `src/<[project].name>`, both of `pyproject.toml`. A
missing name or a wrong config fails with one line, exit 2.
The script lives outside the project: it imports `workflow_config.py` from its own folder and runs the project's
tools with `uv run`.
"""

import argparse
import ast
import hashlib
import os
import re
import shlex
import subprocess
import sys
import tomllib
from fnmatch import fnmatch
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING, Any, NamedTuple

# The tests load this file by path, so its folder is not on the path by itself.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import workflow_config

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable

# pytest's default `norecursedirs`: not searched below an entry of `testpaths`.
NO_RECURSE = (
    "*.egg",
    ".*",
    "_darcs",
    "build",
    "CVS",
    "dist",
    "node_modules",
    "venv",
    "{arch}",
)
# Top folders whose modules are never test helpers, even when `testpaths` covers them:
# imports between source modules are not followed.
SOURCE_FOLDERS = frozenset({".claude", "scripts", "src"})
# A selection of more test files than this runs in parallel: for a few files,
# starting pytest-xdist's workers costs more than it saves.
PARALLEL_ABOVE = 5
# Lines of pytest output shown when it has no failures or errors section.
TAIL_LINES = 40
# The ruff rules the plugin's `ruff_after_edit` hook skips: an edit often resolves them.
WHOLE_FILE_RULES = "F401,F821,F841"
# Color codes and terminal hyperlinks (a forced-color shell makes the tools use them).
ANSI = re.compile(r"\x1b(?:\[[0-9;]*m|\]8;;[^\x1b\x07]*(?:\x1b\\|\x07))")
# typos skips hidden folders such as `.claude/` unless told otherwise.
WHOLE_PROJECT_TYPOS = ["--hidden", "--exclude", ".git"]
FAILURE_SECTION = re.compile(r"^=+ (?:ERRORS|FAILURES) =+$")
# One line of unref's concise output: `path:line:column: code 'name'`.
FINDING_LINE = re.compile(r"^.+:\d+:\d+: [a-z-]+")
SUMMARY_LINE = re.compile(r" in \d+(?:\.\d+)?s\b")
COUNTS = re.compile(r"\d+ (?:passed|failed|errors?|skipped|xfailed|xpassed)\b")


class Result(NamedTuple):
    """A finished tool call: exit code and its combined output."""

    code: int
    output: str


class ChangedFile(NamedTuple):
    """A changed path, relative to the checkout, with forward slashes."""

    path: str
    deleted: bool


class Selection(NamedTuple):
    """The tests for the changed files, and the source files that selected none."""

    tests: list[Path]
    untested: list[Path]


class Step(NamedTuple):
    """One step's outcome: its summary and, when it failed, the output to show."""

    name: str
    ok: bool
    summary: str
    output: str = ""


class SettingsError(Exception):
    """The project's name or workflow settings can't be read; the message says which."""


class Settings(NamedTuple):
    """What differs between projects: package and test folders, extra mappings, the suite's env."""

    package: str
    tests: dict[str, tuple[str, ...]]
    env: dict[str, str]
    # Root `tests/` and pytest's `testpaths`: paths or glob patterns.
    test_folders: tuple[str, ...]
    commands: tuple[workflow_config.CheckCommand, ...] = ()

    @property
    def package_dir(self) -> tuple[str, str]:
        """Return the package folder's parts (src layout)."""
        return ("src", self.package)


def _test_folders(project: dict[str, Any]) -> tuple[str, ...]:
    """Add pytest's `testpaths` of a parsed `pyproject.toml` to root `tests/`."""
    try:
        section = project.get("tool", {}).get("pytest", {})
        value = section.get("ini_options", section).get("testpaths", [])
        entries = shlex.split(value) if isinstance(value, str) else value
        if isinstance(entries, list):
            entries = [
                x.replace("\\", "/") if isinstance(x, str) else x for x in entries
            ]
    except (AttributeError, ValueError) as error:
        message = f"pyproject.toml: [tool.pytest] can't be read: {error}"
        raise SettingsError(message) from error
    # A leading "/" or a drive: absolute on one platform or the other.
    if not isinstance(entries, list) or not all(
        isinstance(x, str) and not x.startswith("/") and ":" not in x for x in entries
    ):
        message = "pyproject.toml: pytest's testpaths must list relative paths"
        raise SettingsError(message)
    folders = [PurePosixPath(x).as_posix() for x in entries if x]
    return tuple(dict.fromkeys(["tests", *folders]))


def load_settings(root: Path) -> Settings:
    """Read package and test folders from `pyproject.toml`, the rest from `workflow.toml`."""
    try:
        project = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
    except (OSError, UnicodeError, tomllib.TOMLDecodeError) as error:
        message = f"pyproject.toml: {' '.join(str(error).split())}"
        raise SettingsError(message) from error
    name = project.get("project", {}).get("name")
    if not isinstance(name, str) or not name:
        message = "pyproject.toml: [project].name is missing"
        raise SettingsError(message)
    try:
        config = workflow_config.load(root)
    except workflow_config.ConfigError as error:
        raise SettingsError(str(error)) from error
    # The import name uv_build derives from the project name.
    package = re.sub(r"[-.]", "_", name.lower())
    folders = _test_folders(project)
    return Settings(
        package, config.check_tests, config.test_env, folders, config.check_commands
    )


if TYPE_CHECKING:
    type Git = Callable[[Path, list[str]], str]
    type Run = Callable[[Path, list[str], dict[str, str]], Result]


def run_git(cwd: Path, args: list[str]) -> str:
    """Run git in `cwd` and return its standard output."""
    done = subprocess.run(["git", *args], cwd=cwd, capture_output=True, check=True)
    return done.stdout.decode("utf-8")


def run_tool(root: Path, command: list[str], env: dict[str, str]) -> Result:
    """Run a tool in `root`, with `env` added to the environment."""
    done = subprocess.run(
        command,
        cwd=root,
        env={**os.environ, **env},
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        check=False,
    )
    output = done.stdout.decode("utf-8", errors="replace")
    return Result(done.returncode, ANSI.sub("", output))


def _listed(output: str) -> list[str]:
    return [path for path in output.split("\0") if path]


def changed_files(root: Path, base: str, git: Git) -> list[ChangedFile]:
    """List the files changed since `base`: committed, staged, unstaged, untracked."""
    merge_base = git(root, ["merge-base", base, "HEAD"]).strip()
    diff = ["diff", "--name-only", "--no-renames", "-z"]
    commands = (
        [*diff, merge_base, "HEAD"],
        [*diff, "--cached"],
        diff,
        ["ls-files", "--others", "--exclude-standard", "-z"],
    )
    paths = {path for command in commands for path in _listed(git(root, command))}
    return [ChangedFile(path, not (root / path).is_file()) for path in sorted(paths)]


def _configured_tests(root: Path, path: Path, settings: Settings) -> list[Path]:
    """Find the existing test files `[check] tests` maps a changed path to."""
    posix = path.as_posix()
    return [
        root / test
        for source, tests in settings.tests.items()
        if (posix.startswith(source) if source.endswith("/") else posix == source)
        for test in tests
        if (root / test).is_file()
    ]


def _mapped_tests(root: Path, path: Path, settings: Settings) -> list[Path]:
    """Find the test files named after a changed source file."""
    if path.suffix != ".py":
        return []
    if path.parts[:2] == settings.package_dir:
        folders = path.parts[2:-1]
        names = [*folders, path.stem]
        if path.stem == "__init__":
            names.pop()  # a package's `__init__.py` is named after the package
        # The first folder names the test folder, the rest name the test file.
        folder = Path("tests", *folders[:1])
        stem = "_".join(names[1:] or names) or settings.package
    elif path.parent == Path("scripts"):
        folder, stem = Path("tests", "scripts"), path.stem
    elif path.parts[0] == ".claude":
        folder, stem = Path("tests", "hooks"), path.stem
    else:
        return []
    return list((root / folder).glob(f"test_{stem}*.py"))


def _module_name(path: Path, settings: Settings) -> str | None:
    """Name the module a changed file is imported as, if tests can import it."""
    parts = path.with_suffix("").parts
    if path.suffix != ".py":
        return None
    if path.parts[:2] == settings.package_dir:
        parts = parts[1:]
    elif (parts[0] == "tests" and path.name.startswith("test_")) or parts[0] not in {
        "scripts",
        "tests",
    }:
        return None
    if parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(parts)


def _imports(root: Path, path: Path) -> set[str]:
    """Collect the module names a file may import; relative ones are named from `root`."""
    try:
        tree = ast.parse(path.read_bytes())
    except SyntaxError:
        return set()  # ruff and pytest report it when the file is checked
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            parts = [node.module] if node.module else []
            if node.level:
                package = path.relative_to(root).parent.parts
                if node.level > len(package) + 1:
                    continue  # points above the checkout
                parts = [*package[: len(package) - node.level + 1], *parts]
            module = ".".join(parts)
            if module:
                names.add(module)
            prefix = f"{module}." if module else ""
            names.update(f"{prefix}{alias.name}" for alias in node.names)
    return names


def _is_helper(path: Path, settings: Settings) -> bool:
    """Tell whether a path is a test folder's module whose imports its importers share."""
    return (
        path.suffix == ".py"
        and path.name != "conftest.py"
        and not path.name.startswith("test_")
        and _in_test_folders(path, settings)
        and (path.parts[0] not in SOURCE_FOLDERS or _in_nested_folder(path, settings))
    )


def _in_nested_folder(path: Path, settings: Settings) -> bool:
    """Tell whether `testpaths` names a test folder inside a source folder around a path.

    Inside `src/` that is a folder below the package folder.
    """
    top = path.parts[0]
    depth = 2 if top == "src" else 1
    nested = tuple(
        folder
        for folder in settings.test_folders
        if (parts := PurePosixPath(folder).parts)[:1] == (top,) and len(parts) > depth
    )
    return _in_test_folders(path, settings._replace(test_folders=nested))


def _helper_names(root: Path, path: Path) -> dict[str, Path]:
    """Name a helper as it may be imported, each name with the folder its importers are in.

    From the root, or as pytest's `prepend` import mode allows: from the first folder
    above that is no package, or from any folder above that one (namespace packages).
    Only the files below that folder are taken to see such a name.
    """
    parts = path.with_suffix("").parts
    if parts[-1] == "__init__":
        parts = parts[:-1]
    base = path.parent
    while base.parts and (root / base / "__init__.py").is_file():
        base = base.parent
    # Every folder's name for the helper differs; the root's comes last.
    return {
        ".".join(parts[len(folder.parts) :]): folder
        for folder in (base, *base.parents)
        if len(parts) > len(folder.parts)
    }


def _targets(root: Path, path: Path, settings: Settings) -> dict[str, Path]:
    """Name what importing a path may look like, each name with its importers' folder."""
    targets = _helper_names(root, path) if _is_helper(path, settings) else {}
    module = _module_name(path, settings)
    if module is not None:
        targets[module] = Path()  # after the helper names: importable from anywhere
    return targets


def _importers(
    root: Path,
    targets: dict[str, Path],
    imports: dict[Path, set[str]],
    helpers: set[Path],
    settings: Settings,
) -> set[Path]:
    """Find the files that import one of `targets`, directly or through `helpers`."""
    found: set[Path] = set()
    pending = [targets]
    while pending:
        names = pending.pop()
        for file, imported in imports.items():
            if file not in found and any(
                name in imported and file.is_relative_to(root / base)
                for name, base in names.items()
            ):
                found.add(file)  # a file is followed once, so cycles end
                if file in helpers:
                    pending.append(_targets(root, file.relative_to(root), settings))
    return found


def _in_test_folders(path: Path, settings: Settings) -> bool:
    """Match a changed path, which may be gone, against the test folders."""
    posix = PurePosixPath(path.as_posix())
    return any(
        folder == "." or posix.full_match(folder) or posix.full_match(f"{folder}/**")
        for folder in settings.test_folders
    )


def _walk_tests(top: Path) -> Iterable[Path]:
    """Find the Python files below a `testpaths` folder, leaving out what pytest skips."""
    for folder, folders, files in top.walk():
        folders[:] = [
            name
            for name in folders
            if not any(fnmatch(name, pattern) for pattern in NO_RECURSE)
            and not (folder / name / "pyvenv.cfg").is_file()
        ]
        yield from (folder / name for name in files if fnmatch(name, "*.py"))


def _passed_over(match: Path, pattern: str) -> bool:
    """Tell whether a wildcard led into a folder pytest does not search."""
    named = PurePosixPath(pattern).parts
    return any(
        part not in named and any(fnmatch(part, skip) for skip in NO_RECURSE)
        for part in match.parts
    )


def _test_modules(root: Path, settings: Settings) -> tuple[set[Path], set[Path]]:
    """List the test files and the helper modules of the test folders."""
    # Root `tests/` is searched whole, whether `testpaths` names it or not.
    found = set((root / "tests").rglob("*.py"))
    named: set[Path] = set()
    for pattern in settings.test_folders:
        if pattern == "tests":
            continue
        for match in [root] if pattern == "." else root.glob(pattern):
            if _passed_over(match.relative_to(root), pattern):
                continue
            if match.is_dir():
                found.update(_walk_tests(match))
            elif match.suffix == ".py":
                named.add(match)  # a file `testpaths` names itself
    tests = named | {path for path in found if path.name.startswith("test_")}
    helpers = {
        path
        for path in found - tests
        if path.is_file() and _is_helper(path.relative_to(root), settings)
    }
    return tests, helpers


def _is_source(path: Path, settings: Settings) -> bool:
    if path.name.startswith("test_") and _in_test_folders(path, settings):
        return False
    if path.suffix == ".py":
        return True
    return path.parts[:2] == settings.package_dir and bool(
        {"templates", "migrations"} & set(path.parts[:-1])
    )


def select_tests(
    root: Path, changed: Iterable[str], settings: Settings | None = None
) -> Selection:
    """Select the test files for the changed paths (relative to `root`).

    `settings` default to `root`'s own (`load_settings`).
    """
    if settings is None:
        settings = load_settings(root)
    tests, helpers = _test_modules(root, settings)
    imports = {file: _imports(root, file) for file in tests | helpers}
    selected: set[Path] = set()
    untested: set[Path] = set()
    for path in map(Path, changed):
        found = set(_mapped_tests(root, path, settings))
        found.update(_configured_tests(root, path, settings))
        if root / path in tests:
            found.add(root / path)
        targets = _targets(root, path, settings)
        found.update(_importers(root, targets, imports, helpers, settings) & tests)
        if path.name == "conftest.py" and _in_test_folders(path, settings):
            folder = root / path.parent
            found.update(test for test in tests if test.is_relative_to(folder))
        selected |= found
        if not found and _is_source(path, settings):
            untested.add(path)
    return Selection(
        sorted(test.relative_to(root) for test in selected), sorted(untested)
    )


def _digests(root: Path, files: list[str]) -> list[bytes]:
    return [hashlib.sha256((root / file).read_bytes()).digest() for file in files]


def _plural(count: int, word: str) -> str:
    return f"{count} {word}{'' if count == 1 else 's'}"


def ruff_step(
    root: Path, files: list[str], targets: list[str], *, fix: bool, run: Run
) -> Step:
    """Run ruff's linter and formatter on `targets`; `files` are what may change."""
    commands = (
        ["uv", "run", "ruff", "check", *(["--fix"] if fix else []), *targets],
        ["uv", "run", "ruff", "format", *([] if fix else ["--check"]), *targets],
    )
    before = _digests(root, files)
    failed = [
        result for command in commands if (result := run(root, command, {})).code != 0
    ]
    fixed = sum(
        old != new for old, new in zip(before, _digests(root, files), strict=True)
    )
    summary = "failed" if failed else "ok"
    if fixed:
        summary += f", {_plural(fixed, 'file')} fixed"
    output = "".join(result.output for result in failed)
    return Step("ruff", not failed, summary, output)


def whole_file_ruff_step(root: Path, files: list[str], *, run: Run) -> Step:
    """Run only the ruff rules the edit hook neither fixes nor reports; fix nothing."""
    command = ["uv", "run", "ruff", "check", "--no-fix", "--select", WHOLE_FILE_RULES]
    result = run(root, [*command, *files], {})
    if result.code == 0:
        return Step("ruff", ok=True, summary="ok")
    return Step("ruff", ok=False, summary="failed", output=result.output)


def pyrefly_step(root: Path, *, run: Run) -> Step:
    """Type check the project."""
    result = run(root, ["uv", "run", "pyrefly", "check"], {})
    if result.code == 0:
        return Step("pyrefly", ok=True, summary="ok")
    count = sum(line.startswith("ERROR ") for line in result.output.splitlines())
    summary = _plural(count, "error") if count else "failed"
    return Step("pyrefly", ok=False, summary=summary, output=result.output)


def unref_step(root: Path, *, run: Run) -> Step:
    """Find dead code. It takes no paths: any file may hold a definition's only use."""
    result = run(root, ["uv", "run", "unref"], {})
    if result.code == 0:
        return Step("unref", ok=True, summary="ok")
    count = sum(bool(FINDING_LINE.match(line)) for line in result.output.splitlines())
    summary = _plural(count, "finding") if count else "failed"
    return Step("unref", ok=False, summary=summary, output=result.output)


def typos_step(root: Path, targets: list[str], *, run: Run) -> Step:
    """Spell check `targets`."""
    result = run(root, ["uv", "run", "typos", "--force-exclude", *targets], {})
    if result.code == 0:
        return Step("typos", ok=True, summary="ok")
    count = sum(line.startswith("error") for line in result.output.splitlines())
    summary = _plural(count, "error") if count else "failed"
    return Step("typos", ok=False, summary=summary, output=result.output)


def _failure_output(output: str) -> str:
    """Cut pytest's output to its failures; without such a section, to its end."""
    lines = output.splitlines()
    for index, line in enumerate(lines):
        if FAILURE_SECTION.match(line):
            return "\n".join(lines[index:])
    return "\n".join(lines[-TAIL_LINES:])


def pytest_step(
    root: Path, files: list[str], *, parallel: bool, env: dict[str, str], run: Run
) -> Step:
    """Run pytest on `files` (none: the whole suite), slow tests included."""
    command = ["uv", "run", "pytest", *files]
    command += ["-m", "slow or not slow", "-q", "--tb=short"]
    if parallel:
        command += ["-n", "auto"]
    result = run(root, command, env)
    ok = result.code == 0
    summaries = [x for x in result.output.splitlines() if SUMMARY_LINE.search(x)]
    counts = COUNTS.findall(summaries[-1]) if summaries else []
    summary = ", ".join(counts)
    if not ok and not any("failed" in x or "error" in x for x in counts):
        summary = ", ".join([f"failed with exit code {result.code}", *counts])
    summary = summary or "ok"
    if files:
        summary += f" ({_plural(len(files), 'file')})"
    output = "" if ok else _failure_output(result.output)
    return Step("tests", ok, summary, output)


def command_step(
    root: Path, command: workflow_config.CheckCommand, *, run: Run
) -> Step:
    """Run a project's check command; show all its output when it fails."""
    try:
        result = run(root, workflow_config.launchable(command.command, root), {})
    except OSError as error:  # the program can't be started at all
        summary = f"failed ({command.command[0]}: can't start)"
        output = " ".join(str(error).split())
        return Step(command.name, ok=False, summary=summary, output=output)
    if result.code == 0:
        return Step(command.name, ok=True, summary="ok")
    summary = f"failed (exit {result.code})"
    return Step(command.name, ok=False, summary=summary, output=result.output)


def _untested_note(untested: list[Path], settings: Settings) -> str:
    if not untested:
        return ""
    package = Path(*settings.package_dir)
    names = [
        (x.relative_to(package) if x.is_relative_to(package) else x).as_posix()
        for x in untested
    ]
    return f"; no tests for: {', '.join(names)}"


def full_steps(
    root: Path, settings: Settings, *, fix: bool, git: Git, run: Run
) -> Iterable[Step]:
    """Check the whole project and run the full suite."""
    listing = git(
        root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]
    )
    python = [x for x in _listed(listing) if x.endswith(".py") and (root / x).is_file()]
    yield ruff_step(root, python, ["."], fix=fix, run=run)
    yield pyrefly_step(root, run=run)
    yield unref_step(root, run=run)
    yield typos_step(root, WHOLE_PROJECT_TYPOS, run=run)
    yield pytest_step(root, [], parallel=True, env=settings.env, run=run)
    for command in settings.commands:
        yield command_step(root, command, run=run)


def changed_steps(
    root: Path, changed: list[ChangedFile], settings: Settings, *, run: Run
) -> Iterable[Step]:
    """Check the changed files and run their tests.

    Ruff has other jobs here: the edit hook formats and fixes, the commit hook and CI enforce.
    """
    present = [x.path for x in changed if not x.deleted]
    python = [path for path in present if path.endswith(".py")]
    if python:
        yield whole_file_ruff_step(root, python, run=run)
    else:
        yield Step("ruff", ok=True, summary="no Python files")
    yield pyrefly_step(root, run=run)
    yield unref_step(root, run=run)
    if present:
        yield typos_step(root, present, run=run)
    else:
        yield Step("typos", ok=True, summary="no files")
    selection = select_tests(root, [x.path for x in changed], settings)
    tests = [path.as_posix() for path in selection.tests]
    if tests:
        parallel = len(tests) > PARALLEL_ABOVE
        step = pytest_step(root, tests, parallel=parallel, env={}, run=run)
    else:
        step = Step("tests", ok=True, summary="no tests selected")
    note = _untested_note(selection.untested, settings)
    yield step._replace(summary=step.summary + note)
    for command in settings.commands:
        if any(command.matches(x.path) for x in changed):
            yield command_step(root, command, run=run)


def _write(text: str) -> None:
    """Print UTF-8, whatever the locale (cp1252 on Windows) says."""
    sys.stdout.flush()
    sys.stdout.buffer.write(f"{text}\n".encode())
    sys.stdout.buffer.flush()


def main(
    argv: list[str] | None = None, *, git: Git = run_git, run: Run = run_tool
) -> int:
    """Run the check; return a process exit code."""
    parser = argparse.ArgumentParser(description=__doc__.partition("\n")[0])
    parser.add_argument(
        "-C",
        "--directory",
        type=Path,
        help="check the git checkout of this folder, not of the current one",
    )
    parser.add_argument(
        "--base", default="origin/main", help="changed files are those since this ref"
    )
    parser.add_argument(
        "--no-fix", action="store_true", help="only report: write no file"
    )
    parser.add_argument(
        "--full", action="store_true", help="whole project and the full test suite"
    )
    args = parser.parse_args(argv)
    fix = not args.no_fix
    start = Path.cwd() if args.directory is None else args.directory
    if not start.is_dir():
        sys.stderr.buffer.write(f"check: {start} is not a folder\n".encode())
        return 2
    try:
        root = Path(git(start, ["rev-parse", "--show-toplevel"]).strip())
        settings = load_settings(root)
        if args.full:
            steps = full_steps(root, settings, fix=fix, git=git, run=run)
        else:
            changed = changed_files(root, args.base, git)
            if not changed:
                _write(f"no changed files since {args.base}\ncheck: ok")
                return 0
            steps = changed_steps(root, changed, settings, run=run)
        failed: list[str] = []
        for step in steps:
            _write(f"{step.name}: {step.summary}")
            if not step.ok:
                failed.append(step.name)
                _write(step.output.rstrip())
    except subprocess.CalledProcessError as error:
        message = error.stderr.decode("utf-8", errors="replace").strip()
        sys.stderr.write(f"check: git failed: {message}\n")
        return 2
    except SettingsError as error:
        sys.stderr.buffer.write(f"check: {error}\n".encode())
        return 2
    _write(f"check: failed ({', '.join(failed)})" if failed else "check: ok")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
