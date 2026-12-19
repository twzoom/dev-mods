"""Tests for the Claude Code status line script."""

import importlib.util
import json
import re
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable

SCRIPT = Path(__file__).parents[1] / "statusline.py"
_spec = importlib.util.spec_from_file_location("statusline", SCRIPT)
assert _spec is not None
assert _spec.loader is not None
statusline = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(statusline)

NOW = 1_800_000_000.0
ANSI = re.compile(r"\033\[[0-9;]*m")

FULL = {
    "model": {"id": "claude-opus-5-5", "display_name": "Opus 5.5"},
    "effort": {"level": "high"},
    "thinking": {"enabled": True},
    "context_window": {"used_percentage": 47.2},
    "cost": {"total_duration_ms": 527_000},
    "rate_limits": {
        "five_hour": {"used_percentage": 32, "resets_at": NOW + 7_500},
        "seven_day": {"used_percentage": 18, "resets_at": NOW + 256_320},
    },
}


@pytest.fixture(autouse=True)
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Keep `main` away from the real `~/.dev-mods`."""
    monkeypatch.setattr(statusline.Path, "home", lambda: tmp_path)
    return tmp_path


def plain(text: str) -> str:
    return ANSI.sub("", text)


def test_full_payload_renders_four_gauge_lines() -> None:
    assert plain(statusline.render(FULL, NOW)).splitlines() == [
        " Opus 5.5  ~  high ",
        " cw ▰▰▰▰▰▱▱▱▱▱ 47.2 % ~ 8m 47s ",
        " 5h ▰▰▰▱▱▱▱▱▱▱ 32 % ~ T-2h05m",
        " 7d ▰▰▱▱▱▱▱▱▱▱ 18 % ~ T-71h12m",
    ]


def test_effort_hidden_without_thinking() -> None:
    data = {"model": {"display_name": "Sonnet"}, "effort": {"level": "high"}}
    assert plain(statusline.render(data, NOW)) == " Sonnet "


def test_empty_payload_renders_nothing() -> None:
    assert statusline.render({}, NOW) == ""


def test_non_dict_payload_renders_nothing() -> None:
    assert statusline.render([1, 2], NOW) == ""


def test_missing_and_null_fields_drop_lines() -> None:
    data = {
        "model": {"display_name": "Sonnet"},
        "context_window": {"used_percentage": None},
        "rate_limits": {"five_hour": {"used_percentage": 10}},
    }
    assert plain(statusline.render(data, NOW)).splitlines() == [
        " Sonnet ",
        " 5h ▰▱▱▱▱▱▱▱▱▱ 10 %",
    ]


def test_workspace_line_shows_branch_and_dirty_mark(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    outputs = {"rev-parse": "main\n", "status": " M a.py\n"}
    monkeypatch.setattr(statusline, "git", lambda _cwd, cmd, *_: outputs[cmd])
    data = {"workspace": {"current_dir": "C:/dev/project"}}
    assert plain(statusline.render(data, NOW)) == " project  ~  main  ✗ "
    outputs["status"] = ""
    assert plain(statusline.render(data, NOW)).endswith("✓ ")


def test_workspace_line_outside_git(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(statusline, "git", lambda *_: None)
    assert plain(statusline.render({"cwd": "/home/me/x"}, NOW)) == " x "


def test_git_returns_none_outside_a_repo(tmp_path: Path) -> None:
    assert statusline.git(str(tmp_path / "missing"), "status") is None


def test_bool_is_not_a_number() -> None:
    assert statusline.number(value=True) is None
    assert statusline.number("5") is None
    assert statusline.number(5) == 5.0


@pytest.mark.parametrize(
    ("pct", "expected"),
    [(-5, 0), (0, 0), (4.9, 0), (5, 1), (47.2, 5), (100, 10), (150, 10)],
)
def test_bar_fill(pct: float, expected: int) -> None:
    drawn = statusline.bar(pct)
    assert (len(drawn), drawn.count("▰")) == (10, expected)


@pytest.mark.parametrize(
    ("seconds", "expected"),
    [
        (-5, "0s"),
        (45, "45s"),
        (240, "4m"),
        (527, "8m 47s"),
        (4_320, "1h 12m"),
        (7_200, "2h"),
    ],
)
def test_fmt_duration(seconds: float, expected: str) -> None:
    assert statusline.fmt_duration(seconds) == expected


@pytest.mark.parametrize(
    ("delta", "expected"),
    [(0, ""), (-10, ""), (45, "T-45s"), (245, "T-4m05s"), (7_500, "T-2h05m")],
)
def test_fmt_countdown(delta: float, expected: str) -> None:
    assert statusline.fmt_countdown(NOW + delta, NOW) == expected


def test_main_reads_stdin_and_prints_lines(
    set_stdin: Callable[[str], None], capsys: pytest.CaptureFixture[str]
) -> None:
    set_stdin(json.dumps(FULL))
    statusline.main()
    out = capsys.readouterr().out
    assert out.count("\n") == 4
    assert "Opus 5.5" in out


def test_main_tolerates_invalid_json(
    set_stdin: Callable[[str], None], capsys: pytest.CaptureFixture[str]
) -> None:
    set_stdin("not json")
    statusline.main()
    assert capsys.readouterr().out == "\n"


def test_writes_limits_json(set_stdin: Callable[[str], None], home: Path) -> None:
    extra = {**FULL["rate_limits"]["five_hour"], "other": 1}
    limits = {**FULL["rate_limits"], "five_hour": extra, "opus": extra}
    set_stdin(json.dumps({**FULL, "rate_limits": limits}))
    statusline.main()
    folder = home / ".dev-mods"
    saved = json.loads((folder / "limits.json").read_text(encoding="utf-8"))
    assert saved.pop("at") > 0
    assert saved == {"v": 1, **FULL["rate_limits"]}
    assert [path.name for path in folder.iterdir()] == ["limits.json"]


@pytest.mark.parametrize("limits", [None, {}, {"five_hour": {"resets_at": NOW}}])
def test_skips_limits_without_rate_limits(tmp_path: Path, limits: object) -> None:
    path = tmp_path / "limits.json"
    statusline.write_limits({"rate_limits": limits}, NOW, path)
    assert not path.exists()
    path.write_text("kept", encoding="utf-8")
    statusline.write_limits({"rate_limits": limits}, NOW, path)
    assert path.read_text(encoding="utf-8") == "kept"


def test_limits_write_failure_still_prints(
    set_stdin: Callable[[str], None],
    capsys: pytest.CaptureFixture[str],
    home: Path,
) -> None:
    target = home / ".dev-mods" / "limits.json"
    target.mkdir(parents=True)  # A folder in the way makes the rename fail.
    set_stdin(json.dumps(FULL))
    statusline.main()
    assert "Opus 5.5" in capsys.readouterr().out
    assert [path.name for path in target.parent.iterdir()] == ["limits.json"]
