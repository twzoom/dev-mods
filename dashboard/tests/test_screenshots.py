"""The dashboard screenshot command reads the review app record."""

import base64
import json
import runpy
import socket
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Generator

SCRIPT = Path(__file__).parents[1] / "screenshots.py"


class FakeTab:
    """Answers as a browser tab that shows every page at once."""

    def __init__(self) -> None:
        """Begin without a request and without a failure."""
        self.sent: list[tuple[str, dict[str, object]]] = []
        self.failure: str | None = None

    def send(self, method: str, **params: object) -> dict[str, object]:
        """Record a command and answer it."""
        self.sent.append((method, params))
        if method == "Page.navigate" and self.failure:
            return {"errorText": self.failure}
        answers: dict[str, dict[str, object]] = {
            "Runtime.evaluate": {"result": {"value": True}},
            "Page.captureScreenshot": {"data": base64.b64encode(b"PNG").decode()},
        }
        return answers.get(method, {})

    def opened(self) -> list[object]:
        """List the addresses of the dashboard that were opened."""
        urls = [params["url"] for method, params in self.sent if "url" in params]
        return [url for url in urls if url != "about:blank"]


def load(monkeypatch: pytest.MonkeyPatch) -> tuple[dict[str, object], FakeTab]:
    module = runpy.run_path(str(SCRIPT))
    names = module["capture"].__globals__
    tab = FakeTab()

    @contextmanager
    def open_tab(executable: str, profile: str) -> Generator[FakeTab]:
        assert executable == "chrome"
        assert Path(profile).is_dir()
        yield tab

    monkeypatch.setitem(names, "browser", lambda: "chrome")
    monkeypatch.setitem(names, "open_tab", open_tab)
    monkeypatch.setattr(names["time"], "sleep", lambda _seconds: None)
    return names, tab


def test_capture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    record = tmp_path / ".claude" / "apps" / "98.json"
    record.parent.mkdir(parents=True)
    record.write_text('{"port": 4181}', encoding="utf-8")
    worktree = tmp_path / ".claude" / "worktrees" / "98"
    worktree.mkdir(parents=True)
    monkeypatch.chdir(worktree)
    steps = tmp_path / "steps.json"
    sizes = [("repos", 800), ("phone", 390)]
    steps.write_text(
        json.dumps([{"name": n, "width": w, "height": 600} for n, w in sizes]),
        encoding="utf-8",
    )
    names, tab = load(monkeypatch)
    capture = names["capture"]
    assert callable(capture)
    out = tmp_path / "out"
    capture(98, steps, out)
    assert (out / "01-repos.png").read_bytes() == b"PNG"
    assert (out / "02-phone.png").read_bytes() == b"PNG"
    assert tab.opened() == ["http://127.0.0.1:4181/"] * 2
    shown = [p for m, p in tab.sent if m == "Emulation.setDeviceMetricsOverride"]
    assert [(p["width"], p["height"], p["mobile"]) for p in shown] == [
        (800, 600, False),
        (390, 600, True),
    ]

    # A page that does not open leaves the picture from before.
    (out / "01-repos.png").write_bytes(b"OLD")
    tab.failure = "net::ERR_CONNECTION_REFUSED"
    with pytest.raises(RuntimeError, match="did not open"):
        capture(98, steps, out)
    assert (out / "01-repos.png").read_bytes() == b"OLD"
    tab.failure = None
    steps.write_text(
        json.dumps([{"name": "../bad", "width": 800, "height": 600}]),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="Invalid screenshot"):
        capture(98, steps, out)


def test_capture_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    names, tab = load(monkeypatch)
    capture = names["capture"]
    assert callable(capture)
    monkeypatch.setitem(names, "app_port", lambda _issue: 4181)
    steps = tmp_path / "steps.json"
    step = {"name": "pane", "width": 800, "height": 600}
    steps.write_text(
        json.dumps([{**step, "path": "/repos/atlas?pane=setup"}]), encoding="utf-8"
    )
    capture(98, steps, tmp_path / "out")
    assert tab.opened() == [
        "http://127.0.0.1:4181/?open=%2Frepos%2Fatlas%3Fpane%3Dsetup"
    ]
    assert (tmp_path / "out" / "01-pane.png").is_file()
    for path in ("//host", "https://host/", "/a\\b", "/" + "a" * 201):
        steps.write_text(json.dumps([{**step, "path": path}]), encoding="utf-8")
        with pytest.raises(ValueError, match="Invalid screenshot path"):
            capture(98, steps, tmp_path / "out")


def test_tab_speaks_the_devtools_protocol() -> None:
    """Long and split messages, a ping and an event in between, and an error."""
    received: list[dict[str, object]] = []

    def frame(first: int, data: bytes) -> bytes:
        size = len(data)
        if size < 126:
            return bytes([first, size]) + data
        if size < 65536:
            return bytes([first, 126]) + size.to_bytes(2) + data
        return bytes([first, 127]) + size.to_bytes(8) + data

    def serve(server: socket.socket) -> None:
        connection, _ = server.accept()
        with connection, connection.makefile("rb") as stream:
            while stream.readline().strip():
                pass
            connection.sendall(b"HTTP/1.1 101 Switching Protocols\r\n\r\n")
            for answer in (
                {"result": {"data": "x" * 70000}},
                {"error": {"message": "no"}},
            ):
                size = stream.read(2)[1] & 0x7F
                if size == 126:
                    size = int.from_bytes(stream.read(2))
                stream.read(4)
                received.append(json.loads(stream.read(size)))
                data = json.dumps({"id": received[-1]["id"], **answer}).encode()
                connection.sendall(
                    frame(0x81, b'{"method": "Page.event"}')
                    + frame(0x01, data[:300])
                    + frame(0x89, b"ping")
                    + frame(0x80, data[300:])
                )

    tab_class = runpy.run_path(str(SCRIPT))["Tab"]
    with socket.create_server(("127.0.0.1", 0)) as server:
        thread = threading.Thread(target=serve, args=(server,))
        thread.start()
        tab = tab_class(f"ws://127.0.0.1:{server.getsockname()[1]}/devtools/page/1")
        assert tab.send("Page.first", url="y" * 200) == {"data": "x" * 70000}
        with pytest.raises(RuntimeError, match="no"):
            tab.send("Page.second")
        tab.close()
        thread.join(timeout=10)
    assert [(each["method"], each["params"]) for each in received] == [
        ("Page.first", {"url": "y" * 200}),
        ("Page.second", {}),
    ]
