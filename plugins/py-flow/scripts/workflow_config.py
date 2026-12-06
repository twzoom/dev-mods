"""The per-project settings of the issue workflow, read from `.claude/workflow.toml` (stdlib only).

Every key is optional; the file itself too. The defaults suit a plain src-layout uv project; the keys are
explained in this project's `.claude/workflow.toml`. A wrong file fails with one line naming the key.
"""

import re
import tomllib
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any, NoReturn

CONFIG = Path(".claude", "workflow.toml")
PLACEHOLDER = re.compile(r"\{([^{}]*)\}")


class ConfigError(Exception):
    """The config file is not valid; the message names the key."""


@dataclass(frozen=True)
class Worktree:
    """How `start` sets up a new worktree."""

    sync: tuple[str, ...] = ("--all-extras",)
    copy: tuple[str, ...] = ()
    setup: tuple[tuple[str, ...], ...] = ()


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
        return any(
            path.startswith(entry) if entry.endswith("/") else path == entry
            for entry in self.paths
        )


@dataclass(frozen=True)
class Config:
    """The whole file; `visible` is None without a `[visible]` section."""

    worktree: Worktree = field(default_factory=Worktree)
    test_env: dict[str, str] = field(default_factory=dict)
    check_tests: dict[str, tuple[str, ...]] = field(default_factory=dict)
    visible: Visible | None = None
    default_merge: str = ""


MERGE_MODES = ("auto", "manual")
SECTIONS = {
    "worktree": {"sync", "copy", "setup"},
    "test": {"env"},
    "check": {"tests"},
    "visible": {"paths", "app", "review_app", "screenshots"},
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
    unknown = sorted(set(data) - set(SECTIONS) - {"default_merge"})
    if unknown:
        _fail(unknown[0], "unknown section")
    return Config(
        worktree=_worktree(_section(data, "worktree")),
        test_env=_test_env(_section(data, "test")),
        check_tests=_check_tests(_section(data, "check")),
        visible=_visible(_section(data, "visible")),
        default_merge=_default_merge(data.get("default_merge")),
    )


def load(root: Path) -> Config:
    """Read `root`'s config; the defaults when there is no file."""
    path = root / CONFIG
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return Config()
    except (OSError, UnicodeError) as error:
        message = f"{CONFIG.as_posix()}: {' '.join(str(error).split())}"
        raise ConfigError(message) from error
    return parse(text)


def substitute(command: tuple[str, ...], **values: str) -> list[str]:
    """Fill the `{name}` placeholders of a checked command."""
    return [
        PLACEHOLDER.sub(lambda match: values[match.group(1)], arg) for arg in command
    ]
