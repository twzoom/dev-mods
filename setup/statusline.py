"""Claude Code status line: "Vertical Vital Signs" (statusline.sh community design by Carlos Dutra).

Ported from the design's bash script to stdlib Python, so it needs neither jq nor python3 and runs on Windows and
macOS. Five lines::

     Opus 5.5 ~ high
     cw ▰▰▰▰▰▱▱▱▱▱ 47.2 % ~ 8m 47s
     5h ▰▰▰▱▱▱▱▱▱▱ 32 % ~ T-2h05m
     7d ▰▰▱▱▱▱▱▱▱▱ 18 % ~ T-71h12m
     my_project ~ main ✓

Claude Code pipes a JSON payload on stdin (see code.claude.com/docs/en/statusline). Many
fields are optional or null (e.g. `rate_limits` only appears for subscribers after the first
API response), so a line is dropped when its data is missing instead of failing.

The payload's `rate_limits` are those of the session's own last API response, so an idle session repeats old ones at
every run. They are saved to `~/.dev-mods/limits.json` only after a new response, and every session shows that newest
reading: `{"v": 1, "at": <epoch seconds>, "five_hour": {"used_percentage", "resets_at"}, "seven_day": {...}}`. A window
that a new response leaves out is kept until its reset, with the `at` it was read. A session without limits of its own, such
as one on an API key, shows the saved ones too.
`~/.dev-mods/limits/<session>` holds the session's `cost.total_api_duration_ms` at its last run, which tells whether
there was a new response.
"""

import contextlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path, PurePath
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable

RESET = "\033[0m"
CYAN = "38;2;0;247;255"
ORANGE = "38;2;228;149;56"
GOLD = "38;2;216;184;112"
SAGE = "38;2;156;192;159"
CLEAN = "38;2;26;255;0"
DIRTY = "38;2;255;0;0"

BAR_WIDTH = 10
FILLED = "▰"
EMPTY = "▱"
MINUTE = 60
HOUR = 60 * MINUTE
DAY = 24 * HOUR
GIT_TIMEOUT = 2
WINDOWS = ("five_hour", "seven_day")
# An older reading shows its age.
OLD = 15 * MINUTE
# On Windows a file can't be replaced while another session reads it, or read while it is replaced.
TRIES = 5
PAUSE = 0.02


def get(data: object, *keys: str) -> object:
    """Return the value at the nested `keys` path, or None if any step is missing."""
    for key in keys:
        if not isinstance(data, dict):
            return None
        data = data.get(key)
    return data


def number(value: object) -> float | None:
    """Return `value` as a float if it is a JSON number (not a bool), else None."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value)


def sgr(style: str, text: str) -> str:
    """Wrap `text` in an ANSI SGR style."""
    return f"\033[{style}m{text}{RESET}"


def bar(pct: float) -> str:
    """Draw a ten-cell bar filled to `pct` (clamped to 0-100, rounded to the nearest cell)."""
    p = min(100, max(0, int(pct)))
    filled = (p * BAR_WIDTH + 50) // 100
    return FILLED * filled + EMPTY * (BAR_WIDTH - filled)


def fmt_pct(pct: float) -> str:
    """Format a percentage as given: 32, 47.2."""
    return f"{pct:.0f}" if pct == int(pct) else f"{pct:.1f}"


def fmt_duration(seconds: float) -> str:
    """Format an elapsed time: 45s, 8m 47s, 8m, 1h 12m, 2h."""
    total = max(0, int(seconds))
    if total < MINUTE:
        return f"{total}s"
    minutes, secs = divmod(total, MINUTE)
    if minutes < MINUTE:
        return f"{minutes}m {secs}s" if secs else f"{minutes}m"
    hours, minutes = divmod(minutes, MINUTE)
    return f"{hours}h {minutes}m" if minutes else f"{hours}h"


def fmt_countdown(resets_at: float, now: float) -> str:
    """Format the time until a reset: T-45s, T-4m05s, T-2h05m; empty once it has passed."""
    diff = int(resets_at) - int(now)
    if diff <= 0:
        return ""
    if diff < MINUTE:
        return f"T-{diff}s"
    if diff < HOUR:
        return f"T-{diff // MINUTE}m{diff % MINUTE:02d}s"
    return f"T-{diff // HOUR}h{diff % HOUR // MINUTE:02d}m"


def model_line(data: object) -> str | None:
    """Model name, plus the effort level while extended thinking is on."""
    name = get(data, "model", "display_name")
    if not isinstance(name, str) or not name:
        return None
    line = sgr(f"1;{CYAN}", f" {name} ")
    effort = get(data, "effort", "level")
    if get(data, "thinking", "enabled") is True and isinstance(effort, str) and effort:
        line += " ~ " + sgr(f"1;{CYAN}", f" {effort} ")
    return line


def context_line(data: object) -> str | None:
    """Context window use as a bar and percentage, then the session's elapsed time."""
    pct = number(get(data, "context_window", "used_percentage"))
    if pct is None:
        return None
    line = (
        sgr(f"1;{ORANGE}", " cw")
        + sgr(ORANGE, f" {bar(pct)} ")
        + sgr(f"1;{ORANGE}", f"{fmt_pct(pct)} %")
    )
    duration_ms = number(get(data, "cost", "total_duration_ms"))
    if duration_ms is not None:
        line += sgr(f"1;{ORANGE}", f" ~ {fmt_duration(duration_ms / 1000)} ")
    return line


def limit_line(
    reading: object, window: str, label: str, color: str, now: float
) -> str | None:
    """Usage of one subscription rate-limit window, the countdown to its reset and the reading's age when old."""
    pct = number(get(reading, window, "used_percentage"))
    if pct is None:
        return None
    resets_at = number(get(reading, window, "resets_at"))
    at = number(get(reading, window, "at"))
    if at is None:
        at = number(get(reading, "at"))
    if resets_at is not None and resets_at <= now:
        pct, note = 0.0, "reset"
    else:
        note = fmt_countdown(resets_at, now) if resets_at is not None else ""
        if at is not None and now - at > OLD:
            age = f"read {fmt_duration((now - at) // MINUTE * MINUTE)} ago"
            note = f"{note} ~ {age}" if note else age
    line = (
        sgr(f"1;{color}", f" {label} ")
        + sgr(color, f"{bar(pct)} ")
        + sgr(f"1;{color}", f"{fmt_pct(pct)} %")
    )
    if note:
        line += sgr(f"1;{color}", f" ~ {note}")
    return line


def git(cwd: str, *args: str) -> str | None:
    """Run git in `cwd`; return its stdout, or None when git fails or is missing."""
    try:
        result = subprocess.run(
            ["git", "-C", cwd, *args],
            capture_output=True,
            check=False,
            timeout=GIT_TIMEOUT,
        )
    except OSError, subprocess.SubprocessError:
        return None
    if result.returncode != 0:
        return None
    return result.stdout.decode("utf-8", errors="replace")


def workspace_line(data: object) -> str | None:
    """Show the current folder, git branch, and a clean (✓) or dirty (✗) mark."""
    cwd = get(data, "workspace", "current_dir")
    if not isinstance(cwd, str) or not cwd:
        cwd = get(data, "cwd")
    if not isinstance(cwd, str) or not cwd:
        return None
    line = sgr("1;2", f" {PurePath(cwd).name} ")
    branch = git(cwd, "rev-parse", "--abbrev-ref", "HEAD")
    if branch is None:
        return line
    status = git(cwd, "status", "--porcelain")
    mark = sgr(DIRTY, "✗") if status else sgr(CLEAN, "✓")
    return line + sgr("2", " ~ ") + sgr("1;2", f" {branch.strip()} ") + f" {mark} "


def render(data: object, now: float, reading: object = None) -> str:
    """Build the status line (one line per available gauge) from the payload and the newest `reading` of the limits."""
    limits = reading or get(data, "rate_limits")
    lines = [
        model_line(data),
        context_line(data),
        limit_line(limits, "five_hour", "5h", GOLD, now),
        limit_line(limits, "seven_day", "7d", SAGE, now),
        workspace_line(data),
    ]
    return "\n".join(line for line in lines if line)


def retry[T](action: Callable[[], T]) -> T:
    """Run a file action, again for a moment while another session has the file open."""
    for _ in range(TRIES - 1):
        try:
            return action()
        except PermissionError:
            time.sleep(PAUSE)
    return action()


def replace_file(path: Path, text: str) -> None:
    """Write `path` in one step, so that no other session reads half of it."""
    path.parent.mkdir(parents=True, exist_ok=True)
    # A name of its own: several sessions can write at once.
    handle, name = tempfile.mkstemp(dir=path.parent, prefix="limits-", suffix=".tmp")
    partial = Path(name)
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as file:
            file.write(text)
        retry(lambda: partial.replace(path))
    except OSError:
        partial.unlink(missing_ok=True)
        raise


def remove_old(folder: Path, pattern: str, before: float) -> None:
    """Remove the files of `folder` last written `before` a time."""
    for path in folder.glob(pattern):
        with contextlib.suppress(OSError):
            if path.is_file() and path.stat().st_mtime < before:
                path.unlink()


def payload_reading(data: object, now: float) -> dict[str, object] | None:
    """Return the payload's rate limits as a reading of `now`, or None without any."""
    reading: dict[str, object] = {}
    for window in WINDOWS:
        used = number(get(data, "rate_limits", window, "used_percentage"))
        if used is None:
            continue
        resets_at = number(get(data, "rate_limits", window, "resets_at"))
        reading[window] = {"used_percentage": used, "resets_at": resets_at}
    return {"v": 1, "at": now, **reading} if reading else None


def saved_reading(path: Path) -> dict[str, object] | None:
    """Return the newest reading that any session saved."""
    try:
        reading = json.loads(retry(lambda: path.read_text(encoding="utf-8")))
    except OSError, ValueError:
        return None
    if get(reading, "v") != 1 or number(get(reading, "at")) is None:
        return None
    return reading


def with_kept(
    reading: dict[str, object], last: object, now: float
) -> dict[str, object]:
    """Add the windows of the `last` reading that `reading` lacks and that have not been reset."""
    kept: dict[str, object] = {}
    for window in WINDOWS:
        old = get(last, window)
        resets_at = number(get(old, "resets_at"))
        if window in reading or not isinstance(old, dict) or resets_at is None:
            continue
        if resets_at > now:
            kept[window] = {"at": get(last, "at"), **old}
    return {**reading, **kept}


def spent_before(seen: Path) -> float | None:
    """Return the session's API time at its last run, or None for its first run."""
    try:
        return float(seen.read_text(encoding="utf-8"))
    except FileNotFoundError, ValueError:
        return None


def newest_limits(data: object, now: float, folder: Path) -> dict[str, object] | None:
    """Save the payload's rate limits if they are new, and return the newest reading of all sessions."""
    path = folder / "limits.json"
    session = get(data, "session_id")
    spent = number(get(data, "cost", "total_api_duration_ms"))
    if (
        isinstance(session, str)
        and re.fullmatch(r"[\w-]+", session, re.ASCII)
        and spent is not None
    ):
        # A failure never costs the status line; the next run tries again.
        with contextlib.suppress(OSError):
            seen = folder / "limits" / session
            before = spent_before(seen)
            if before != spent:
                reading = payload_reading(data, now)
                # Nobody knows how old the limits of a session seen for the first time are. `/clear` resets the time
                # without a response.
                if before is not None and spent > before and reading:
                    reading = with_kept(reading, saved_reading(path), now)
                    replace_file(path, json.dumps(reading))
                replace_file(seen, str(spent))
                if before is None:
                    remove_old(seen.parent, "*", now - 30 * DAY)
                    # Claude Code can stop a run before it renames its file.
                    remove_old(folder, "limits-*.tmp", now - HOUR)
    return saved_reading(path)


def main() -> None:
    """Read the payload from stdin and print the status line."""
    try:
        data = json.loads(
            sys.stdin.buffer.read().decode("utf-8", errors="replace") or "{}"
        )
    except json.JSONDecodeError:
        data = {}
    # Windows consoles default to cp1252, which cannot encode ▰, ✓ or ✗.
    if isinstance(sys.stdout, io.TextIOWrapper):
        sys.stdout.reconfigure(encoding="utf-8")
    now = time.time()
    reading = newest_limits(data, now, Path.home() / ".dev-mods")
    sys.stdout.write(render(data, now, reading) + "\n")


if __name__ == "__main__":
    main()
