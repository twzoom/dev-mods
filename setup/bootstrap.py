# /// script
# requires-python = ">=3.14"
# ///
"""Check shared tools or apply a Claude Code machine profile.

    uv run --no-project setup/bootstrap.py --shared
    uv run --no-project setup/bootstrap.py --profile personal|work [--dry-run]

`settings.base.json` only fills gaps: a value the machine already has is kept. `profiles/<name>.json` holds what makes
that kind of machine different, and its values are set even over existing ones. No key is ever removed. A profile
with a `statusLine` also gets `statusline.py` copied beside the settings; one without never touches the status line.
Files that change are backed up first.
"""

import argparse
import copy
import json
import os
import shutil
import sys
import time
from pathlib import Path
from typing import Any

SETUP = Path(__file__).resolve().parent
PROFILES = ("personal", "work")
# In a profile's status line command: the settings folder, with forward slashes.
CLAUDE_DIR = "{claude_dir}"
OLD_MARKETPLACE = "claude-gh-status"

type Settings = dict[str, Any]


class SetupError(Exception):
    """A file can't be read or written; the message names it."""


def default_claude_dir() -> Path:
    """Return the folder of the user settings."""
    configured = os.environ.get("CLAUDE_CONFIG_DIR")
    return Path(configured) if configured else Path.home() / ".claude"


def read_settings(path: Path) -> Settings:
    """Read a settings file; empty when there is none."""
    try:
        text = path.read_text(encoding="utf-8-sig")
        data = json.loads(text) if text.strip() else {}
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as error:
        message = f"{path}: {error}"
        raise SetupError(message) from error
    if not isinstance(data, dict):
        message = f"{path}: not a JSON object"
        raise SetupError(message)
    return data


def load_profile(name: str, claude_dir: Path) -> Settings:
    """Read a profile, with the settings folder filled into its status line."""
    profile = read_settings(SETUP / "profiles" / f"{name}.json")
    line = profile.get("statusLine")
    if line:
        line["command"] = line["command"].replace(CLAUDE_DIR, claude_dir.as_posix())
    return profile


def _merge(target: Settings, source: Settings, *, replace: bool) -> None:
    for key, value in source.items():
        if key not in target:
            target[key] = copy.deepcopy(value)
        elif isinstance(value, dict) and isinstance(target[key], dict):
            _merge(target[key], value, replace=replace)
        elif replace:
            target[key] = copy.deepcopy(value)


def merge(current: Settings, base: Settings, profile: Settings) -> Settings:
    """Return `current` with the gaps filled from `base` and the profile's values set."""
    merged = copy.deepcopy(current)
    _merge(merged, base, replace=False)
    _merge(merged, profile, replace=True)
    return merged


def changes(old: Settings, new: Settings, prefix: str = "") -> list[str]:
    """Describe the keys `new` adds to `old` or sets differently, one line each."""
    lines = []
    for key, value in new.items():
        name = f"{prefix}{key}"
        if key not in old:
            lines.append(f"add {name} = {json.dumps(value, ensure_ascii=False)}")
        elif isinstance(value, dict) and isinstance(old[key], dict):
            lines += changes(old[key], value, f"{name}.")
        elif old[key] != value:
            before = json.dumps(old[key], ensure_ascii=False)
            after = json.dumps(value, ensure_ascii=False)
            lines.append(f"set {name}: {before} -> {after}")
    return lines


def kept(merged: Settings, base: Settings, prefix: str = "") -> list[str]:
    """Describe the machine's own values that differ from the shared ones."""
    lines = []
    for key, value in base.items():
        name = f"{prefix}{key}"
        if isinstance(value, dict) and isinstance(merged[key], dict):
            lines += kept(merged[key], value, f"{name}.")
        elif merged[key] != value:
            mine = json.dumps(merged[key], ensure_ascii=False)
            shared = json.dumps(value, ensure_ascii=False)
            lines.append(f"keep {name} = {mine} (shared: {shared})")
    return lines


def back_up(path: Path) -> Path:
    """Copy `path` beside itself under a new name and return it."""
    stamp = int(time.time())
    count = 0
    while True:
        suffix = f".bak.{stamp}" + (f".{count}" if count else "")
        backup = path.with_name(path.name + suffix)
        try:
            with backup.open("xb") as file:
                file.write(path.read_bytes())
        except FileExistsError:
            count += 1
        else:
            return backup


def write(path: Path, data: bytes, *, dry_run: bool) -> list[str]:
    """Replace `path` with `data`, backing up what was there; say what happened."""
    lines = []
    if dry_run:
        return [f"would write {path}"]
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        lines.append(f"backed up {path.name} to {back_up(path).name}")
    # Whole or not at all: Claude Code may read the file at any time.
    partial = path.with_name(path.name + ".new")
    partial.write_bytes(data)
    partial.replace(path)
    lines.append(f"wrote {path}")
    return lines


def owner_steps(profile: str, claude_dir: Path, base: Settings) -> list[str]:
    """Return what is left to do by hand."""
    login = "gh auth login"
    if profile == "work":
        login += " --hostname <your GitHub host>"
    steps = [
        f"Check that uv, git and gh are installed, then run: {login}",
        f"In Claude Code: /plugin marketplace remove {OLD_MARKETPLACE} (if listed)",
        "In /plugin, check the marketplaces; if claude-mods is missing: /plugin marketplace add twzoom/dev-mods",
        "Install what is missing: "
        + ", ".join(f"/plugin install {name}" for name in base["enabledPlugins"]),
        "In /plugin -> Marketplaces: turn on auto-update for claude-mods",
    ]
    old = claude_dir / "statusline.ps1"
    if profile == "personal" and old.exists():
        steps.append(f"Delete {old} once the new status line shows")
    return steps


def bootstrap(
    profile_name: str,
    claude_dir: Path,
    *,
    dry_run: bool,
    restore_directory: bool = False,
) -> list[str]:
    """Apply the shared settings and a profile; return the report."""
    base = read_settings(SETUP / "settings.base.json")
    profile = load_profile(profile_name, claude_dir)
    path = claude_dir / "settings.json"
    current = read_settings(path)
    if restore_directory:
        if not isinstance(current.get("env", {}), dict):
            message = "expected an env object"
            raise SetupError(message)
        profile.setdefault("env", {})["CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR"] = "1"
    merged = merge(current, base, profile)
    report = changes(current, merged) + kept(merged, base)
    try:
        if profile.get("statusLine"):
            script = claude_dir / "statusline.py"
            data = (SETUP / "statusline.py").read_bytes()
            if not script.exists() or script.read_bytes() != data:
                report += write(script, data, dry_run=dry_run)
        if merged == current:
            report.append(f"{path}: nothing to change")
        else:
            text = json.dumps(merged, indent=2, ensure_ascii=False) + "\n"
            report += write(path, text.encode("utf-8"), dry_run=dry_run)
    except OSError as error:
        message = f"{error.filename or claude_dir}: {error.strerror or error}"
        raise SetupError(message) from error
    steps = owner_steps(profile_name, claude_dir, base)
    report += ["", "Left to do:"]
    report += [f"{number}. {step}" for number, step in enumerate(steps, start=1)]
    return report


def main(argv: list[str] | None = None) -> int:
    """Run the bootstrap; return a process exit code."""
    parser = argparse.ArgumentParser(description=(__doc__ or "").partition("\n")[0])
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--shared", action="store_true", help="only check shared tools on PATH"
    )
    mode.add_argument("--profile", choices=PROFILES, help="apply Claude Code settings")
    parser.add_argument(
        "--restore-directory",
        action="store_true",
        help="restore Claude's project directory after commands",
    )
    parser.add_argument("--dry-run", action="store_true", help="only report")
    parser.add_argument(
        "--claude-dir", type=Path, help="settings folder (default: ~/.claude)"
    )
    args = parser.parse_args(argv)
    if args.shared:
        if args.claude_dir is not None:
            parser.error("--claude-dir requires --profile")
        missing = False
        for tool in ("uv", "git", "gh"):
            found = shutil.which(tool)
            sys.stdout.write(f"{tool}: {'found' if found else 'missing'}\n")
            if not found:
                missing = True
        sys.stdout.write("Check gh auth status and run gh auth login if needed.\n")
        return int(missing)

    claude_dir = (args.claude_dir or default_claude_dir()).expanduser().resolve()
    try:
        report = bootstrap(
            args.profile,
            claude_dir,
            dry_run=args.dry_run,
            restore_directory=args.restore_directory,
        )
    except SetupError as error:
        sys.stderr.buffer.write(f"bootstrap: {error}\n".encode())
        return 1
    sys.stdout.flush()
    sys.stdout.buffer.write(("\n".join(report) + "\n").encode("utf-8"))
    sys.stdout.buffer.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
