"""The per-project settings of the issue workflow, read from `workflow.toml` (stdlib only).

Every key is optional; the file itself too. The defaults suit a plain src-layout uv project; the keys are
explained in this project's `workflow.toml`. A wrong file fails with one line naming the key.
"""

import os
import re
import shutil
import tomllib
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any, NoReturn

import workflow_paths

CONFIG = Path("workflow.toml")
PLACEHOLDER = re.compile(r"\{([^{}]*)\}")


class ConfigError(Exception):
    """The config file is not valid; the message names the key."""


@dataclass(frozen=True)
class Worktree:
    """How `start` sets up a new worktree."""

    sync: tuple[str, ...] = ("--all-extras",)
    copy: tuple[str, ...] = ()
    setup: tuple[tuple[str, ...], ...] = ()


def _under(path: str, entries: tuple[str, ...]) -> bool:
    """Return whether a path is one of `entries` or lies under one ending in "/"."""
    return any(
        path.startswith(entry) if entry.endswith("/") else path == entry
        for entry in entries
    )


@dataclass(frozen=True)
class CheckCommand:
    """An extra check of `[[check.commands]]`, run at the checkout's root."""

    name: str
    command: tuple[str, ...]
    paths: tuple[str, ...] = ()

    def matches(self, path: str) -> bool:
        """Return whether a changed path lies under one of `paths`."""
        return _under(path, self.paths)


@dataclass(frozen=True)
class Visible:
    """The agent UI check: which changes need it, the review app and the screenshot script."""

    paths: tuple[str, ...] = ()
    app: tuple[str, ...] = ()
    screenshots: str = ""
    review_app: tuple[str, ...] = ()

    @property
    def review_command(self) -> tuple[str, ...]:
        """The app `review` starts: `review_app`, else `app`."""
        return self.review_app or self.app

    def matches(self, path: str) -> bool:
        """Return whether a changed path lies under one of `paths`."""
        return _under(path, self.paths)


@dataclass(frozen=True)
class RoleModel:
    """A role's entry in `[models]`."""

    tier: str
    effort: str = ""


# The default tier of each role.
ROLES = {
    "plan": "strongest",
    "review": "strongest",
    "code": "balanced",
    "research": "fast",
}
TIERS = ("strongest", "balanced", "fast")


@dataclass(frozen=True)
class Config:
    """The whole file; `visible` is None without a `[visible]` section."""

    worktree: Worktree = field(default_factory=Worktree)
    test_env: dict[str, str] = field(default_factory=dict)
    local_only: tuple[str, ...] = ()
    check_tests: dict[str, tuple[str, ...]] = field(default_factory=dict)
    check_commands: tuple[CheckCommand, ...] = ()
    visible: Visible | None = None
    default_merge: str = ""
    no_ci: bool = False
    models: dict[str, RoleModel] = field(default_factory=dict)


MERGE_MODES = ("auto", "manual")
SECTIONS = {
    "worktree": {"sync", "copy", "setup"},
    "test": {"env", "local_only"},
    "check": {"tests", "commands"},
    "visible": {"paths", "app", "review_app", "screenshots"},
    "models": set(ROLES),
}


def _fail(key: str, why: str) -> NoReturn:
    message = f"{CONFIG.as_posix()}: {key}: {why}"
    raise ConfigError(message)


def _strings(value: object, key: str) -> tuple[str, ...]:
    if not isinstance(value, list) or not all(isinstance(x, str) for x in value):
        _fail(key, "must be a list of strings")
    return tuple(value)


def _command(value: object, key: str, allowed: set[str]) -> tuple[str, ...]:
    command = _strings(value, key)
    if not command or not command[0]:
        _fail(key, "must name a program")
    for arg in command:
        for name in PLACEHOLDER.findall(arg):
            if not allowed:
                _fail(key, f"takes no placeholders, found {{{name}}}")
            if name not in allowed:
                known = ", ".join(f"{{{x}}}" for x in sorted(allowed))
                _fail(key, f"unknown placeholder {{{name}}} (known: {known})")
    return command


def _relative(value: str, key: str) -> str:
    path = PurePosixPath(value)
    # `.` has no parts: it names the root itself.
    if not path.parts or "\\" in value or path.is_absolute() or ".." in path.parts:
        _fail(key, f"{value!r} must be a relative path with forward slashes")
    if ":" in path.parts[0]:
        _fail(key, f"{value!r} must be a relative path with forward slashes")
    return value


def _section(data: dict[str, Any], name: str) -> dict[str, Any] | None:
    section = data.get(name)
    if section is None:
        return None
    if not isinstance(section, dict):
        _fail(name, "must be a table")
    unknown = sorted(set(section) - SECTIONS[name])
    if unknown:
        _fail(f"{name}.{unknown[0]}", "unknown key")
    return section


def _worktree(section: dict[str, Any] | None) -> Worktree:
    if section is None:
        return Worktree()
    default = Worktree()
    sync = _strings(section.get("sync", list(default.sync)), "worktree.sync")
    copy = _strings(section.get("copy", []), "worktree.copy")
    for path in copy:
        _relative(path, "worktree.copy")
    setup = section.get("setup", [])
    if not isinstance(setup, list):
        _fail("worktree.setup", "must be a list of commands")
    commands = tuple(_command(x, "worktree.setup", {"root", "worktree"}) for x in setup)
    return Worktree(sync, copy, commands)


def _test_env(section: dict[str, Any] | None) -> dict[str, str]:
    env = {} if section is None else section.get("env", {})
    if not isinstance(env, dict) or not all(isinstance(v, str) for v in env.values()):
        _fail("test.env", "must be a table of strings")
    return dict(env)


def _local_only(section: dict[str, Any] | None) -> tuple[str, ...]:
    words = [] if section is None else section.get("local_only", [])
    args = _strings(words, "test.local_only")
    if not all(args):
        _fail("test.local_only", "must not hold empty words")
    return args


def _check_tests(section: dict[str, Any] | None) -> dict[str, tuple[str, ...]]:
    tests = {} if section is None else section.get("tests", {})
    if not isinstance(tests, dict):
        _fail("check.tests", "must be a table of lists of test files")
    mapping = {}
    for source, files in tests.items():
        key = f"check.tests.{source}"
        _relative(source, key)
        mapping[source] = tuple(_relative(x, key) for x in _strings(files, key))
    return mapping


# Step names of `py-check`; a command named so would be mistaken for one.
STEP_NAMES = frozenset({"ruff", "pyrefly", "unref", "typos", "tests"})
COMMAND_KEYS = {"name", "paths", "command"}


def _check_command(value: object, key: str) -> CheckCommand:
    if not isinstance(value, dict):
        _fail(key, "must be a table")
    unknown = sorted(set(value) - COMMAND_KEYS)
    if unknown:
        _fail(f"{key}.{unknown[0]}", "unknown key")
    name = value.get("name")
    if not isinstance(name, str) or not name.strip():
        _fail(f"{key}.name", "must be a non-empty string")
    if name in STEP_NAMES:
        _fail(f"{key}.name", f"{name!r} is a step of py-check")
    if "command" not in value:
        _fail(f"{key}.command", "is missing")
    command = _command(value["command"], f"{key}.command", set())
    paths = _strings(value.get("paths", []), f"{key}.paths")
    for path in paths:
        _relative(path, f"{key}.paths")
    return CheckCommand(name, command, paths)


def _check_commands(section: dict[str, Any] | None) -> tuple[CheckCommand, ...]:
    commands = [] if section is None else section.get("commands", [])
    if not isinstance(commands, list):
        _fail("check.commands", "must be a list of tables")
    parsed = tuple(
        _check_command(x, f"check.commands[{index}]")
        for index, x in enumerate(commands)
    )
    names = [x.name for x in parsed]
    for index, name in enumerate(names):
        if name in names[:index]:
            _fail(f"check.commands[{index}].name", f"{name!r} is repeated")
    return parsed


def launchable(command: tuple[str, ...], root: Path) -> list[str]:
    """Return the words with the program found, so Windows shims such as `npm.cmd` start.

    A bare name is looked up on `PATH` only; a word with a slash is a path from `root`. A program that is not found
    is left as written, for the start to fail on.
    """
    program, *args = command
    if "/" in program or "\\" in program:
        path = root / program
        found = shutil.which(path) or str(path)
    else:
        # A name with its folder: Windows' `which` would search the current folder first.
        folders = os.environ.get("PATH", "").split(os.pathsep)
        found = next(
            (
                x
                for folder in folders
                if folder and (x := shutil.which(Path(folder, program)))
            ),
            None,
        )
    return [found or program, *args]


def _visible(section: dict[str, Any] | None) -> Visible | None:
    if section is None:
        return None
    paths = _strings(section.get("paths", []), "visible.paths")
    for path in paths:
        _relative(path, "visible.paths")
    app = section.get("app")
    command = () if app is None else _command(app, "visible.app", {"worktree", "port"})
    review = section.get("review_app")
    review_command = (
        ()
        if review is None
        else _command(review, "visible.review_app", {"worktree", "port"})
    )
    screenshots = section.get("screenshots", "")
    if not isinstance(screenshots, str):
        _fail("visible.screenshots", "must be a string")
    if screenshots:
        _relative(screenshots, "visible.screenshots")
    return Visible(paths, command, screenshots, review_command)


def _models(section: dict[str, Any] | None) -> dict[str, RoleModel]:
    models = {}
    for role, value in (section or {}).items():
        key = f"models.{role}"
        table = value if isinstance(value, dict) else {"tier": value}
        if unknown := sorted(set(table) - {"tier", "effort"}):
            _fail(f"{key}.{unknown[0]}", "unknown key")
        tier = table.get("tier")
        if tier not in TIERS:
            _fail(key, f"tier must be one of {', '.join(TIERS)}")
        effort = table.get("effort", "")
        if not isinstance(effort, str):
            _fail(f"{key}.effort", "must be a string")
        models[role] = RoleModel(str(tier), effort)
    return models


def _default_merge(value: object) -> str:
    if value is None:
        return ""
    if value not in MERGE_MODES:
        _fail("default_merge", 'must be "auto" or "manual"')
    return str(value)


def parse(text: str) -> Config:
    """Check and read the config text; raise ConfigError naming the key."""
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError as error:
        message = f"{CONFIG.as_posix()}: {error}"
        raise ConfigError(message) from error
    unknown = sorted(set(data) - set(SECTIONS) - {"default_merge", "no_ci"})
    if unknown:
        _fail(unknown[0], "unknown section")
    no_ci = data.get("no_ci", False)
    if not isinstance(no_ci, bool):
        _fail("no_ci", "must be a boolean")
    check = _section(data, "check")
    return Config(
        worktree=_worktree(_section(data, "worktree")),
        test_env=_test_env(_section(data, "test")),
        local_only=_local_only(_section(data, "test")),
        check_tests=_check_tests(check),
        check_commands=_check_commands(check),
        visible=_visible(_section(data, "visible")),
        no_ci=no_ci,
        default_merge=_default_merge(data.get("default_merge")),
        models=_models(_section(data, "models")),
    )


def load(root: Path) -> Config:
    """Read `root`'s config; the defaults when there is no file."""
    try:
        path = workflow_paths.paths(root)["config"]
    except workflow_paths.ConflictError as error:
        raise ConfigError(str(error)) from error
    name = path.relative_to(root).as_posix()
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return Config()
    except (OSError, UnicodeError) as error:
        message = f"{name}: {' '.join(str(error).split())}"
        raise ConfigError(message) from error
    try:
        return parse(text)
    except ConfigError as error:
        message = f"{name}: {str(error).removeprefix('workflow.toml: ')}"
        raise ConfigError(message) from error


def substitute(command: tuple[str, ...], **values: str) -> list[str]:
    """Fill the `{name}` placeholders of a checked command."""
    return [
        PLACEHOLDER.sub(lambda match: values[match.group(1)], arg) for arg in command
    ]
