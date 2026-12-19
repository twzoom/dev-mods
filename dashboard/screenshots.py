"""Capture a sample dashboard using installed Chromium browsers."""

import argparse
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import quote

# A screen address of the dashboard, as the preview server accepts it.
SCREEN = re.compile(r"/(?!/)[A-Za-z0-9_.~/?=&%-]{0,199}")


def browser() -> str:
    """Find an installed Chrome or Edge."""
    for name in ("google-chrome", "chrome", "msedge"):
        if found := shutil.which(name):
            return found
    candidates = [
        Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        Path("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
    ]
    for variable in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
        if directory := os.environ.get(variable):
            candidates.extend(
                Path(directory) / relative
                for relative in (
                    "Google/Chrome/Application/chrome.exe",
                    "Microsoft/Edge/Application/msedge.exe",
                )
            )
    for path in candidates:
        if path.is_file():
            return str(path)
    msg = "Install Chrome or Edge to capture dashboard screenshots"
    raise RuntimeError(msg)


def app_port(issue: int) -> int:
    """Find the app record in the main checkout."""
    for folder in (Path.cwd(), *Path.cwd().parents):
        for base in (".agents", ".claude"):
            record = folder / base / "apps" / f"{issue}.json"
            if record.is_file():
                return int(json.loads(record.read_text(encoding="utf-8"))["port"])
    msg = f"No app record for issue {issue}"
    raise RuntimeError(msg)


def capture(issue: int, steps: Path, out: Path) -> None:
    """Capture each requested viewport to a numbered PNG."""
    port = app_port(issue)
    executable = browser()
    out.mkdir(parents=True, exist_ok=True)
    specifications = json.loads(steps.read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory() as profile:
        for index, step in enumerate(specifications, 1):
            name = step["name"]
            width, height = int(step["width"]), int(step["height"])
            if not re.fullmatch(r"[a-z0-9-]+", name) or min(width, height) <= 0:
                msg = "Invalid screenshot name or dimensions"
                raise ValueError(msg)
            path = step.get("path")
            if path is not None and not SCREEN.fullmatch(path):
                msg = "Invalid screenshot path"
                raise ValueError(msg)
            query = "" if path is None else f"?open={quote(path, safe='')}"
            target = (out / f"{index:02d}-{name}.png").resolve()
            with tempfile.TemporaryDirectory(dir=out) as scratch:
                fresh = Path(scratch).resolve() / target.name
                subprocess.run(
                    [
                        executable,
                        "--headless",
                        "--disable-gpu",
                        "--no-first-run",
                        f"--user-data-dir={profile}",
                        f"--window-size={width},{height}",
                        "--virtual-time-budget=3000",
                        f"--screenshot={fresh}",
                        f"http://127.0.0.1:{port}/{query}",
                    ],
                    check=True,
                    timeout=30,
                    capture_output=True,
                )
                if not fresh.is_file():
                    msg = f"Browser did not create {target.name}"
                    raise RuntimeError(msg)
                fresh.replace(target)


def main() -> None:
    """Run the py-flow screenshot command."""
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["run"])
    parser.add_argument("--issue", type=int, required=True)
    parser.add_argument("--steps", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    capture(args.issue, args.steps, args.out)


if __name__ == "__main__":
    main()
