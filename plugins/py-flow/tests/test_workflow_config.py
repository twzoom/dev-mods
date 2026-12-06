"""Tests for reading the per-project workflow settings (`.claude/workflow.toml`)."""

import importlib.util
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


def test_no_file_gives_the_defaults(tmp_path: Path) -> None:
    loaded = config.load(tmp_path)
    assert loaded == config.Config()
    assert loaded.worktree.sync == ("--all-extras",)
    assert loaded.worktree.copy == ()
    assert loaded.worktree.setup == ()
    assert loaded.test_env == {}
    assert loaded.check_tests == {}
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


def test_unreadable_config_fails_with_one_line(tmp_path: Path) -> None:
    (tmp_path / ".claude" / "workflow.toml").mkdir(parents=True)
    with pytest.raises(config.ConfigError) as raised:
        config.load(tmp_path)
    assert str(raised.value).startswith(".claude/workflow.toml: ")
    assert "\n" not in str(raised.value)


def test_this_repository_merges_automatically() -> None:
    assert config.load(Path(__file__).parents[3]).default_merge == "auto"
