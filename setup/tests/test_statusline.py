"""Tests for the Claude Code status line script."""

import importlib.util
import json
import os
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


def payload(
    spent: float, five: float | None = 32, week: float = 18, session: str = "one"
) -> dict[str, object]:
    """Return what Claude Code sends after `spent` milliseconds of API time."""
    limits = {"seven_day": {"used_percentage": week, "resets_at": NOW + 256_320}}
    if five is not None:
        limits["five_hour"] = {"used_percentage": five, "resets_at": NOW + 7_500}
    return {
        "session_id": session,
        "cost": {"total_api_duration_ms": spent},
        "rate_limits": limits,
    }


def used(reading: dict[str, dict[str, float]] | None) -> list[float | None]:
    assert reading is not None
    return [
        reading[window]["used_percentage"] if window in reading else None
        for window in statusline.WINDOWS
    ]


def test_an_idle_session_never_replaces_the_newest_limits(tmp_path: Path) -> None:
    old = payload(500, five=None, week=51, session="idle")
    statusline.newest_limits(old, NOW - 9_000, tmp_path)
    statusline.newest_limits(payload(0), NOW - 60, tmp_path)
    reading = statusline.newest_limits(payload(100, 37, 88), NOW, tmp_path)
    assert (reading["at"], used(reading)) == (NOW, [37, 88])
    text = (tmp_path / "limits.json").read_text(encoding="utf-8")
    # The idle session runs again without a new response, and shows the newest limits too.
    assert used(statusline.newest_limits(old, NOW + 30, tmp_path)) == [37, 88]
    assert (tmp_path / "limits.json").read_text(encoding="utf-8") == text


def test_a_new_response_can_lower_the_limits(tmp_path: Path) -> None:
    for spent, week in [(0, 39), (100, 39), (200, 3)]:
        statusline.newest_limits(payload(spent, week=week), NOW + spent, tmp_path)
    saved = json.loads((tmp_path / "limits.json").read_text(encoding="utf-8"))
    assert (saved["v"], saved["at"], used(saved)) == (1, NOW + 200, [32, 3])


def test_keeps_a_window_that_a_new_response_leaves_out(tmp_path: Path) -> None:
    for spent in (0, 100):
        statusline.newest_limits(payload(spent, 37, 88), NOW, tmp_path)
    # Kept twice in a row, it still has the time it was read.
    for spent in (200, 300):
        data = payload(spent, five=None, week=89)
        reading = statusline.newest_limits(data, NOW + 5 * spent, tmp_path)
    assert (reading["at"], used(reading)) == (NOW + 1_500, [37, 89])
    lines = plain(statusline.render({}, NOW + 1_500, reading)).splitlines()
    assert lines[0].endswith("37 % ~ T-1h40m ~ read 25m ago")
    assert "read" not in lines[1]
    # Nothing is known of a window that was reset since.
    data = payload(400, five=None)
    assert used(statusline.newest_limits(data, NOW + 7_500, tmp_path)) == [None, 18]


def test_clear_does_not_make_limits_new(tmp_path: Path) -> None:
    statusline.newest_limits(payload(500), NOW, tmp_path)
    assert statusline.newest_limits(payload(0), NOW, tmp_path) is None
    assert used(statusline.newest_limits(payload(10), NOW, tmp_path)) == [32, 18]


@pytest.mark.parametrize(
    "change",
    [
        {"session_id": None},
        {"session_id": "../out"},
        {"cost": {}},
        {"rate_limits": None},
        {"rate_limits": {"five_hour": {"resets_at": NOW}}},
    ],
)
def test_skips_payloads_that_tell_nothing_new(
    tmp_path: Path, change: dict[str, object]
) -> None:
    folder = tmp_path / "state"
    for spent in (0, 100):
        data = {**payload(spent), **change}
        assert statusline.newest_limits(data, NOW, folder) is None
    assert not (folder / "limits.json").exists()
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize("text", ["", "[]", "{}", '{"v": 2, "at": 1}'])
def test_ignores_an_unreadable_reading(tmp_path: Path, text: str) -> None:
    (tmp_path / "limits.json").write_text(text, encoding="utf-8")
    assert statusline.saved_reading(tmp_path / "limits.json") is None


def test_shows_the_newest_reading_with_its_age() -> None:
    def shown(age: float) -> list[str]:
        reading = statusline.payload_reading(payload(0, 37, 88), NOW - age)
        return plain(statusline.render(FULL, NOW, reading)).splitlines()[2:]

    assert shown(60) == [
        " 5h ▰▰▰▰▱▱▱▱▱▱ 37 % ~ T-2h05m",
        " 7d ▰▰▰▰▰▰▰▰▰▱ 88 % ~ T-71h12m",
    ]
    assert shown(1_000)[0].endswith("37 % ~ T-2h05m ~ read 16m ago")


def test_a_window_past_its_reset_is_empty() -> None:
    reading = {
        "v": 1,
        "at": NOW - 9_000,
        "five_hour": {"used_percentage": 60, "resets_at": NOW - 1},
    }
    assert plain(statusline.render({}, NOW, reading)) == " 5h ▱▱▱▱▱▱▱▱▱▱ 0 % ~ reset"


def test_retries_while_another_session_has_the_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(statusline.time, "sleep", lambda _: None)
    failures = [PermissionError(), PermissionError()]

    def action() -> str:
        if failures:
            raise failures.pop()
        return "done"

    assert statusline.retry(action) == "done"


def test_removes_old_files(tmp_path: Path) -> None:
    sessions = tmp_path / "limits"
    sessions.mkdir()
    ages = {
        tmp_path / "limits-old.tmp": 2 * statusline.HOUR,
        tmp_path / "limits-new.tmp": 60,
        tmp_path / "other.json": 90 * statusline.DAY,
        sessions / "old": 31 * statusline.DAY,
        sessions / "recent": 5 * statusline.DAY,
    }
    for path, age in ages.items():
        path.write_text("1", encoding="utf-8")
        os.utime(path, (NOW - age, NOW - age))
    statusline.newest_limits(payload(0), NOW, tmp_path)
    left = {path.name for path in tmp_path.rglob("*") if path.is_file()}
    assert left == {"limits-new.tmp", "other.json", "recent", "one"}


def test_a_failed_save_still_prints_and_is_tried_again(
    set_stdin: Callable[[str], None],
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    home: Path,
) -> None:
    monkeypatch.setattr(statusline, "PAUSE", 0)
    folder = home / ".dev-mods"
    statusline.newest_limits(payload(0), NOW, folder)
    (folder / "limits.json").mkdir()  # A folder in the way makes the rename fail.
    set_stdin(json.dumps({**FULL, **payload(100)}))
    statusline.main()
    assert "Opus 5.5" in capsys.readouterr().out
    assert [path.name for path in folder.glob("*.tmp")] == []
    (folder / "limits.json").rmdir()
    assert used(statusline.newest_limits(payload(100), NOW, folder)) == [32, 18]
