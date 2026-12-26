"""Capture a sample dashboard using installed Chromium browsers."""

import argparse
import base64
import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager
from http.client import HTTPConnection
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import quote, urlsplit

if TYPE_CHECKING:
    from collections.abc import Generator

# A screen address of the dashboard, as the preview server accepts it.
SCREEN = re.compile(r"/(?!/)[A-Za-z0-9_.~/?=&%-]{0,199}")

# The width up to which the page has its phone layout.
PHONE = 480
# What stands for a frame's size when two or eight bytes with the size follow.
LONG, LONGER = 126, 127
LOADED = (
    "document.readyState === 'complete' && !!document.querySelector('main')"
    " && !document.body.innerText.includes('Loading…')"
)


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


class Tab:
    """A browser tab, driven with the DevTools protocol over a WebSocket."""

    def __init__(self, address: str) -> None:
        """Connect to the tab's WebSocket address."""
        url = urlsplit(address)
        self.last = 0
        self.socket = socket.create_connection((url.hostname, url.port), timeout=30)
        self.stream = self.socket.makefile("rb")
        key = base64.b64encode(os.urandom(16)).decode()
        self.socket.sendall(
            f"GET {url.path} HTTP/1.1\r\nHost: {url.netloc}\r\nUpgrade: websocket\r\n"
            f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n".encode()
        )
        if b" 101 " not in self.stream.readline():
            msg = "The browser refused the connection"
            raise RuntimeError(msg)
        while self.stream.readline().strip():
            pass

    def close(self) -> None:
        """Close the connection."""
        self.stream.close()
        self.socket.close()

    def read(self, count: int) -> bytes:
        """Read exactly this many bytes."""
        data = self.stream.read(count)
        if len(data) < count:
            msg = "The browser closed the connection"
            raise RuntimeError(msg)
        return data

    def message(self) -> dict[str, Any]:
        """Read one message, which can come in several frames."""
        parts = b""
        while True:
            first, size = self.read(2)
            if size == LONG:
                size = int.from_bytes(self.read(2))
            elif size == LONGER:
                size = int.from_bytes(self.read(8))
            data = self.read(size)
            # Control frames can stand between the frames of a message.
            if first & 0x08:
                continue
            parts += data
            if first & 0x80:
                return json.loads(parts)

    def send(self, method: str, **params: object) -> dict[str, Any]:
        """Run one command and return its result."""
        self.last += 1
        data = json.dumps(
            {"id": self.last, "method": method, "params": params}
        ).encode()
        size = len(data)
        head = (
            bytes([0x81, 0x80 | size])
            if size < LONG
            else bytes([0x81, 0x80 | LONG]) + size.to_bytes(2)
        )
        # What a client sends is masked. A mask of zeros leaves it as it is.
        self.socket.sendall(head + bytes(4) + data)
        while (answer := self.message()).get("id") != self.last:
            pass
        if "error" in answer:
            raise RuntimeError(answer["error"]["message"])
        return answer["result"]


@contextmanager
def open_tab(executable: str, profile: str) -> Generator[Tab]:
    """Start the browser without a window and connect to its tab."""
    process = subprocess.Popen(
        [
            executable,
            "--headless",
            "--disable-gpu",
            "--no-first-run",
            f"--user-data-dir={profile}",
            "--remote-debugging-port=0",
            "about:blank",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        record = Path(profile) / "DevToolsActivePort"
        deadline = time.monotonic() + 30
        while not (record.is_file() and record.read_text(encoding="utf-8").strip()):
            if time.monotonic() > deadline:
                msg = "The browser did not start"
                raise RuntimeError(msg)
            time.sleep(0.1)
        port = record.read_text(encoding="utf-8").split()[0]
        connection = HTTPConnection("127.0.0.1", int(port), timeout=30)
        connection.request("GET", "/json/list")
        tabs = json.loads(connection.getresponse().read())
        connection.close()
        tab = Tab(
            next(tab["webSocketDebuggerUrl"] for tab in tabs if tab["type"] == "page")
        )
        try:
            yield tab
        finally:
            tab.close()
    finally:
        process.terminate()
        process.wait(timeout=30)


def shoot(tab: Tab, url: str, width: int, height: int) -> bytes:
    """Open an address in a viewport of exactly this size and return its picture.

    A window is never narrower than about 500 pixels on Windows, so the size is emulated.
    """
    tab.send(
        "Emulation.setDeviceMetricsOverride",
        width=width,
        height=height,
        deviceScaleFactor=1,
        mobile=width <= PHONE,
    )
    tab.send("Page.navigate", url="about:blank")
    failure = tab.send("Page.navigate", url=url).get("errorText")
    if failure:
        msg = f"The dashboard did not open: {failure}"
        raise RuntimeError(msg)
    deadline = time.monotonic() + 20
    while not tab.send("Runtime.evaluate", expression=LOADED)["result"].get("value"):
        if time.monotonic() > deadline:
            msg = "The dashboard did not finish loading"
            raise RuntimeError(msg)
        time.sleep(0.1)
    # Fonts and a transcript arrive after the first state.
    time.sleep(1)
    return base64.b64decode(tab.send("Page.captureScreenshot", format="png")["data"])


def capture(issue: int, steps: Path, out: Path) -> None:
    """Capture each requested viewport to a numbered PNG."""
    port = app_port(issue)
    executable = browser()
    out.mkdir(parents=True, exist_ok=True)
    specifications = json.loads(steps.read_text(encoding="utf-8"))
    with (
        tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile,
        open_tab(executable, profile) as tab,
    ):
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
            picture = shoot(tab, f"http://127.0.0.1:{port}/{query}", width, height)
            (out / f"{index:02d}-{name}.png").write_bytes(picture)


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
