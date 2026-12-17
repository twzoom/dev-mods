"""Tests for reading the per-project workflow settings (`.claude/workflow.toml`)."""

import importlib.util
import shutil
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).parents[1] / "scripts" / "workflow_config.py"
PROJECT_CONFIG = Path(__file__).parent / "fixtures" / "workflow.toml"
_spec = importlib.util.spec_from_file_location("workflow_config", SCRIPT)
assert _spec is not None
assert _spec.loader is not None
config = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(config)

PACKAGE = "src/sample_app"
# The real one: the `no_programs` fixture hides every program.
WHICH = shutil.which


def test_no_file_gives_the_defaults(tmp_path: Path) -> None:
    loaded = config.load(tmp_path)
    assert loaded == config.Config()
    assert loaded.worktree.sync == ("--all-extras",)
    assert loaded.worktree.copy == ()
    assert loaded.worktree.setup == ()
    assert loaded.test_env == {}
    assert loaded.check_tests == {}
    assert loaded.check_commands == ()
    assert loaded.visible is None


def test_empty_sections_give_the_defaults() -> None:
    loaded = config.parse("[worktree]\n[test]\n[check]\n")
    assert loaded == config.Config()
    assert config.parse("[visible]\n").visible == config.Visible()


def test_a_filled_in_config() -> None:
    loaded = config.parse(PROJECT_CONFIG.read_text(encoding="utf-8"))
    assert loaded.worktree.sync == ("--all-extras",)
    assert loaded.worktree.setup == (
        (
            *("uv", "run", "--no-project", "scripts/copy_data.py"),
            *("{root}", "{worktree}"),
        ),
    )
    assert loaded.test_env == {"SAMPLE_REQUIRE_DATA": "1"}
    assert loaded.default_merge == "auto"
    assert loaded.check_tests[f"{PACKAGE}/domain/assets/"] == (
        "tests/ui/test_theme.py",
    )
    assert loaded.check_commands == (
        config.CheckCommand(
            "web", ("npm", "--prefix", "web", "run", "check"), ("web/", "package.json")
        ),
    )
    visible = loaded.visible
    assert visible is not None
    assert visible.app[:2] == ("webserver", "run")
    assert visible.app[-2:] == ("--", "--test-data")


def test_review_command_is_review_app_else_app() -> None:
    both = config.parse('[visible]\napp = ["a"]\nreview_app = ["r"]\n').visible
    only_app = config.parse('[visible]\napp = ["a"]\n').visible
    assert both is not None
    assert only_app is not None
    assert both.review_command == ("r",)
    assert only_app.review_command == ("a",)
    assert config.Visible().review_command == ()


def test_the_starter_file_gives_a_manual_default() -> None:
    text = SCRIPT.with_name("workflow.starter.toml").read_text(encoding="utf-8")
    assert config.parse(text) == config.Config(default_merge="manual")


def test_local_only() -> None:
    parse = config.parse
    assert parse("").local_only == ()
    assert parse('[test]\nlocal_only = ["-m", "x"]\n').local_only == ("-m", "x")
    for bad in ('"tests"', '[""]', "[1]"):
        with pytest.raises(config.ConfigError, match=r"test\.local_only"):
            parse(f"[test]\nlocal_only = {bad}\n")


def test_check_commands_keep_their_order_and_paths_are_optional() -> None:
    loaded = config.parse(
        '[[check.commands]]\nname = "lint"\ncommand = ["npm", "run", "lint"]\n'
        '[[check.commands]]\nname = "types"\ncommand = ["tsc"]\npaths = ["web/"]\n'
    )
    assert loaded.check_commands == (
        config.CheckCommand("lint", ("npm", "run", "lint")),
        config.CheckCommand("types", ("tsc",), ("web/",)),
    )
    lint, types = loaded.check_commands
    assert not lint.matches("web/a.ts")
    assert types.matches("web/a.ts")
    assert not types.matches("webx/a.ts")


def _program(folder: Path, name: str) -> Path:
    """Make a program file that `which` finds: a `.cmd` shim on Windows."""
    path = folder / (f"{name}.cmd" if sys.platform == "win32" else name)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("", encoding="utf-8")
    path.chmod(0o755)
    return path


def test_launchable_finds_a_shim_on_path_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(shutil, "which", WHICH)
    shim = _program(tmp_path / "bin", "tool")
    _program(tmp_path / "here", "local")
    monkeypatch.setenv("PATH", str(tmp_path / "bin"))
    monkeypatch.chdir(tmp_path / "here")
    root = tmp_path / "root"
    found = config.launchable(("tool", "run", "x"), root)
    assert [Path(found[0]).resolve(), *found[1:]] == [shim.resolve(), "run", "x"]
    # Not on PATH: left as written, even when the current folder has it.
    assert config.launchable(("local", "a"), root) == ["local", "a"]


def test_launchable_resolves_a_slash_path_from_the_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(shutil, "which", WHICH)
    root = tmp_path / "root"
    script = _program(root / "web" / "bin", "lint")
    monkeypatch.chdir(tmp_path)
    found = config.launchable(("web/bin/lint", "--all"), root)
    assert Path(found[0]).resolve() == script.resolve()
    assert found[1:] == ["--all"]
    assert config.launchable(("web/bin/gone",), root) == [str(root / "web/bin/gone")]


def test_visible_matches_folders_by_prefix_and_files_exactly() -> None:
    visible = config.Visible(paths=("a/ui/", "a/theme.py"))
    assert visible.matches("a/ui/x/y.py")
    assert visible.matches("a/theme.py")
    assert not visible.matches("a/theme.py.bak")
    assert not visible.matches("a/uix.py")
    assert not config.Visible().matches("a/ui/x.py")


@pytest.mark.parametrize("mode", ["auto", "manual"])
def test_default_merge_is_read(mode: str) -> None:
    assert config.parse(f'default_merge = "{mode}"\n').default_merge == mode
    assert config.parse("").default_merge == ""


def test_substitute_fills_placeholders() -> None:
    command = ("run", "{worktree}/app.py", "--port={port}", "{worktree}")
    assert config.substitute(command, worktree="W", port="8") == [
        "run",
        "W/app.py",
        "--port=8",
        "W",
    ]


@pytest.mark.parametrize(
    ("text", "error"),
    [
        ("[worktre]\n", "worktre: unknown section"),
        ("[worktree]\nsynk = []\n", "worktree.synk: unknown key"),
        ("worktree = 1\n", "worktree: must be a table"),
        ('[worktree]\nsync = "--all-extras"\n', "worktree.sync: must be a list"),
        ("[worktree]\ncopy = [1]\n", "worktree.copy: must be a list of strings"),
        ('[worktree]\ncopy = ["."]\n', "worktree.copy: '.' must be a relative"),
        ('[visible]\npaths = ["./"]\n', "visible.paths: './' must be a relative"),
        ('[worktree]\ncopy = ["../x"]\n', "worktree.copy: '../x' must be a relative"),
        ('[worktree]\ncopy = ["C:/x"]\n', "worktree.copy: 'C:/x' must be a relative"),
        ('[worktree]\ncopy = ["/x"]\n', "worktree.copy: '/x' must be a relative"),
        ("[worktree]\ncopy = ['a\\b']\n", "worktree.copy: 'a\\\\b' must be a relative"),
        ('[worktree]\nsetup = ["uv"]\n', "worktree.setup: must be a list of strings"),
        ("[worktree]\nsetup = [[]]\n", "worktree.setup: must name a program"),
        ('[worktree]\nsetup = "uv"\n', "worktree.setup: must be a list of commands"),
        (
            '[worktree]\nsetup = [["x", "{port}"]]\n',
            "worktree.setup: unknown placeholder {port} (known: {root}, {worktree})",
        ),
        ("[test]\nenv = { A = 1 }\n", "test.env: must be a table of strings"),
        ('[test]\nenv = ["A"]\n', "test.env: must be a table of strings"),
        ('[check]\ntests = ["x"]\n', "check.tests: must be a table"),
        ('[check]\ntests = { "a/" = "t.py" }\n', "check.tests.a/: must be a list"),
        ('[check]\ntests = { "../a" = [] }\n', "check.tests.../a: '../a' must be"),
        ('[visible]\npaths = "a/"\n', "visible.paths: must be a list of strings"),
        ('[visible]\napp = ["x", "{root}"]\n', "visible.app: unknown placeholder"),
        (
            '[visible]\nreview_app = ["x", "{root}"]\n',
            "visible.review_app: unknown placeholder",
        ),
        ('[check]\ncommands = { name = "x" }\n', "check.commands: must be a list"),
        ("[check]\ncommands = [1]\n", "check.commands[0]: must be a table"),
        ('[[check.commands]]\ncommand = ["x"]\n', "commands[0].name: must be a non-"),
        (
            '[[check.commands]]\nname = " "\ncommand = ["x"]\n',
            "check.commands[0].name: must be a non-empty string",
        ),
        ('[[check.commands]]\nname = "x"\n', "check.commands[0].command: is missing"),
        (
            '[[check.commands]]\nname = "x"\ncommand = []\n',
            "check.commands[0].command: must name a program",
        ),
        (
            '[[check.commands]]\nname = "x"\ncommand = ["x", "{worktree}"]\n',
            "check.commands[0].command: takes no placeholders, found {worktree}",
        ),
        (
            '[[check.commands]]\nname = "x"\ncommand = ["x"]\nrun = 1\n',
            "check.commands[0].run: unknown key",
        ),
        (
            '[[check.commands]]\nname = "x"\ncommand = ["x"]\npaths = "web/"\n',
            "check.commands[0].paths: must be a list of strings",
        ),
        (
            '[[check.commands]]\nname = "x"\ncommand = ["x"]\npaths = ["../w"]\n',
            "check.commands[0].paths: '../w' must be a relative",
        ),
        (
            '[[check.commands]]\nname = "tests"\ncommand = ["x"]\n',
            "check.commands[0].name: 'tests' is a step of py-check",
        ),
        (
            '[[check.commands]]\nname = "x"\ncommand = ["a"]\n' * 2,
            "check.commands[1].name: 'x' is repeated",
        ),
        ("[visible]\nscreenshots = 1\n", "visible.screenshots: must be a string"),
        ('default_merge = "never"\n', 'default_merge: must be "auto" or "manual"'),
        ("default_merge = 1\n", 'default_merge: must be "auto" or "manual"'),
        ("[worktree\n", "Expected ']'"),
    ],
)
def test_invalid_config_fails_with_one_line_naming_the_key(
    tmp_path: Path, text: str, error: str
) -> None:
    (tmp_path / ".claude").mkdir()
    (tmp_path / ".claude" / "workflow.toml").write_text(text, encoding="utf-8")
    with pytest.raises(config.ConfigError) as raised:
        config.load(tmp_path)
    message = str(raised.value)
    assert message.startswith(".claude/workflow.toml: ")
    assert error in message
    assert "\n" not in message


def test_models() -> None:
    loaded = config.parse(
        '[models]\nplan = "balanced"\nreview = { tier = "strongest", effort = "high" }\n'
    )
    assert loaded.models == {
        "plan": config.RoleModel("balanced"),
        "review": config.RoleModel("strongest", "high"),
    }


@pytest.mark.parametrize(
    ("text", "error"),
    [
        ('coder = "fast"', "models.coder: unknown key"),
        ('plan = "opus"', "models.plan: tier must be one of"),
        ("plan = 1", "models.plan: tier must be one of"),
        ('plan = { effort = "low" }', "models.plan: tier must be one of"),
        ('plan = { tier = "fast", model = "x" }', "models.plan.model: unknown key"),
        ('plan = { tier = "fast", effort = 1 }', "models.plan.effort: must be"),
    ],
)
def test_invalid_models(text: str, error: str) -> None:
    with pytest.raises(config.ConfigError, match=error):
        config.parse(f"[models]\n{text}\n")


def test_unreadable_config_fails_with_one_line(tmp_path: Path) -> None:
    (tmp_path / ".claude" / "workflow.toml").mkdir(parents=True)
    with pytest.raises(config.ConfigError) as raised:
        config.load(tmp_path)
    assert str(raised.value).startswith(".claude/workflow.toml: ")
    assert "\n" not in str(raised.value)


def test_this_repository_merges_automatically() -> None:
    assert config.load(Path(__file__).parents[3]).default_merge == "auto"


def test_shared_settings_and_conflict(tmp_path: Path) -> None:
    shared = tmp_path / ".agents/workflow.toml"
    shared.parent.mkdir()
    shared.write_text("no_ci = true", encoding="utf-8")
    assert config.load(tmp_path).no_ci
    legacy = tmp_path / ".claude/workflow.toml"
    legacy.parent.mkdir()
    legacy.touch()
    with pytest.raises(config.ConfigError, match=r"agents.*claude"):
        config.load(tmp_path)
