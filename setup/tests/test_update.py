"""Exercise the updater against fake CLI executables on PATH."""

import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).parents[1] / "update.py"
FAKE = """
import json
import os
import sys
from pathlib import Path

tool, *args = sys.argv[1:]
if tool == "node":
    assert Path(args[0]).name == "trust-hooks.ts"
    assert "agent-events@claude-mods" in args[-1] and "0.1.0" in args[-1]
    assert "a@claude-mods" not in args[-1]
    with Path("calls").open("a", encoding="utf-8") as log:
        log.write("node trust-hooks.ts\\n")
    if not os.getenv("SILENT_HELPER"):
        print("verified")
    sys.exit("hook failure" if os.getenv("FAIL_TOOL") == tool else 0)
with Path("calls").open("a", encoding="utf-8") as log:
    log.write(" ".join(sys.argv[1:]) + "\\n")
state = Path(tool + ".updated")
added = Path(tool + ".added")
if tool == "agy":
    if args[1] == "list":
        version = "2" if state.exists() else os.getenv("AGY_VERSION", "1")
        print(json.dumps([] if not state.exists() and not os.getenv("IMPORTED") else
                         [{"name": "py-flow", "version": version, "source": "claude-code"},
                          {"name": "agent-events", "version": "1", "source": "local"},
                          {"name": "other", "version": "9", "source": "claude-code"}]))
    elif os.getenv("FAIL_TOOL") == tool:
        sys.exit("offline")
    elif args[1] == "import" and not os.getenv("IMPORTED"):
        state.touch()
    elif args[1] == "import":
        print("[skip] py-flow (already imported, use --force to re-import)")
    elif args[1:] == ["install", str(Path.cwd() / "Claude cache"), "--force"] and not os.getenv("STALE"):
        state.touch()
elif args[1] == "list":
    row = {"version": "2" if state.exists() else "1", "enabled": False}
    if tool == "claude":
        rows = [dict(row, id="a@claude-mods", scope="user"),
                dict(row, id="b@other", scope="local")]
        if os.getenv("IMPORTED"):
            rows.extend(dict(id=plugin, scope=scope, version="2",
                             installPath=str(Path.cwd() / "Claude cache"))
                        for plugin, scope in [("py-flow@claude-mods", "user"),
                                              ("py-flow@claude-mods", "project"),
                                              ("py-flow@other", "user"),
                                              ("agent-events@claude-mods", "user"),
                                              ("other@claude-mods", "user")])
        if os.getenv("PARTIAL"):
            rows.insert(0, dict(id="first@claude-mods", scope="local", version="1"))
        if added.exists():
            rows.append(dict(id="agent-events@claude-mods", scope="user",
                             version="0.1.0"))
        if os.getenv("DISABLED_REQUIRED"):
            rows.append(dict(row, id="agent-events@claude-mods", scope="user"))
        print(json.dumps(rows))
    else:
        rows = [dict(row, pluginId="a@claude-mods")]
        if added.exists():
            rows.append(dict(pluginId="agent-events@claude-mods", version="0.1.0"))
        if os.getenv("DISABLED_REQUIRED"):
            rows.append(dict(row, pluginId="agent-events@claude-mods"))
        print(json.dumps({"installed": rows,
                          "available": [{"pluginId": "c@claude-mods"}]}))
elif os.getenv("FAIL_TOOL") == tool or "first@claude-mods" in args:
    sys.exit("offline")
elif args[1] in ("install", "add"):
    added.touch()
elif args[1] == "update" or tool == "codex":
    state.touch()
    print(json.dumps({"selectedMarketplaces": ["claude-mods"], "errors": []}))
"""


@pytest.fixture
def commands(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Install only test commands in the child process search path."""
    monkeypatch.setenv("PATH", str(tmp_path))
    (tmp_path / "fake.py").write_text(FAKE, encoding="utf-8")
    for tool in ("claude", "codex", "agy", "node"):
        if sys.platform == "win32":
            path = tmp_path / f"{tool}.cmd"
            script = f'@"{sys.executable}" fake.py {tool} %*'
        else:
            path = tmp_path / tool
            script = f'#!/bin/sh\nexec "{sys.executable}" fake.py {tool} "$@"\n'
        path.write_text(script, encoding="utf-8")
        path.chmod(0o700)
    return tmp_path


def invoke(folder: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        cwd=folder,
        capture_output=True,
        encoding="utf-8",
        check=False,
    )


def test_update(commands: Path) -> None:
    result = invoke(commands)
    assert result.returncode == 0, result.stderr
    assert result.stdout.count("1 -> 2") == 2
    assert "antigravity py-flow: missing -> 2" in result.stdout
    assert (commands / "calls").read_text(encoding="utf-8").splitlines() == [
        "claude plugin list --json",
        "claude plugin marketplace update claude-mods",
        "claude plugin update a@claude-mods --scope user",
        "claude plugin install agent-events@claude-mods --scope user",
        "claude plugin list --json",
        "codex plugin list --json --marketplace claude-mods",
        "codex plugin marketplace upgrade claude-mods --json",
        "codex plugin add agent-events@claude-mods",
        "codex plugin list --json --marketplace claude-mods",
        "node trust-hooks.ts",
        "agy plugin list --json",
        "agy plugin import claude",
        "agy plugin list --json",
    ]
    assert invoke(commands).stdout.count("nothing changed") == 3


@pytest.mark.parametrize("tool", ["claude", "codex"])
def test_failure(commands: Path, monkeypatch: pytest.MonkeyPatch, tool: str) -> None:
    monkeypatch.setenv("FAIL_TOOL", tool)
    result = invoke(commands)
    assert result.returncode == 1
    assert tool in result.stderr
    assert "offline" in result.stderr
    assert "1 -> 2" in result.stdout
    assert "Restart" in result.stdout.splitlines()[-1]


def test_partial_failure(commands: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PARTIAL", "1")
    result = invoke(commands)
    assert result.returncode == 1
    assert "first@claude-mods" in result.stderr
    assert "first@claude-mods (local): 1 -> 1" in result.stdout
    assert "a@claude-mods (user): 1 -> 2" in result.stdout
    assert "codex a@claude-mods: 1 -> 2" in result.stdout


def test_installs_missing_required_plugin(commands: Path) -> None:
    first = invoke(commands)
    assert first.returncode == 0, first.stderr
    assert "claude agent-events@claude-mods (user): missing -> 0.1.0" in first.stdout
    assert "codex agent-events@claude-mods: missing -> 0.1.0" in first.stdout
    (commands / "calls").unlink()

    assert invoke(commands).returncode == 0
    calls = (commands / "calls").read_text(encoding="utf-8")
    assert "install" not in calls
    assert "plugin add" not in calls


def test_disabled_required_plugin_stays_off(
    commands: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DISABLED_REQUIRED", "1")
    result = invoke(commands)

    assert result.returncode == 0, result.stderr
    calls = (commands / "calls").read_text(encoding="utf-8")
    assert "plugin install" not in calls
    assert "plugin add" not in calls
    assert "plugin enable" not in calls
    assert "trust-hooks.ts" not in calls


def test_codex_hook_update(commands: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for _ in range(2):
        assert invoke(commands, "--tool", "codex").returncode == 0
    assert (commands / "calls").read_text(encoding="utf-8").count(
        "node trust-hooks.ts"
    ) == 2
    monkeypatch.setenv("FAIL_TOOL", "node")
    result = invoke(commands, "--tool", "codex")
    assert result.returncode == 1
    assert "hook failure" in result.stderr
    monkeypatch.delenv("FAIL_TOOL")
    monkeypatch.setenv("SILENT_HELPER", "1")
    result = invoke(commands, "--tool", "codex")
    assert result.returncode == 1
    assert "did not confirm hook trust" in result.stderr


def test_dry_run_lists_install(commands: Path) -> None:
    output = invoke(commands, "--dry-run").stdout

    assert "claude plugin install agent-events@claude-mods --scope user" in output
    assert "codex plugin add agent-events@claude-mods" in output
    assert "trust-hooks.ts" in output
    assert "agy plugin install <Claude plugin directory> --force" in output
    assert not (commands / "calls").exists()


def test_preview(commands: Path) -> None:
    result = invoke(commands, "--dry-run")
    assert result.returncode == 0
    assert "claude plugin update" in result.stdout
    assert "codex plugin marketplace upgrade" in result.stdout
    assert not (commands / "calls").exists()


def test_missing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATH", str(tmp_path))
    result = invoke(tmp_path)
    assert result.returncode == 0
    assert result.stdout.count("skipped") == 3


@pytest.mark.parametrize(
    ("recipe", "args"),
    [
        ("update", ["--dry-run"]),
        (
            "bootstrap",
            ["--profile", "personal", "--claude-dir", "test path", "--dry-run"],
        ),
    ],
)
def test_recipe(tmp_path: Path, recipe: str, args: list[str]) -> None:
    if not (just := shutil.which("just")):
        pytest.skip("just is optional")
    shutil.copyfile(SCRIPT.parents[1] / "justfile", tmp_path / "justfile")
    setup = tmp_path / "setup"
    setup.mkdir()
    (setup / f"{recipe}.py").write_text(
        "import sys\nsys.stdout.write(repr(sys.argv[1:]))\n",
        encoding="utf-8",
    )
    result = subprocess.run(
        [just, recipe, *args],
        cwd=tmp_path,
        capture_output=True,
        encoding="utf-8",
        check=True,
    )
    assert result.stdout.strip() == repr(args)


def test_tool_option(commands: Path) -> None:
    result = invoke(commands, "--tool", "codex")
    assert result.returncode == 0, result.stderr
    calls = (commands / "calls").read_text(encoding="utf-8").splitlines()
    assert {call.split()[0] for call in calls} == {"codex", "node"}


def test_antigravity(commands: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("IMPORTED", "1")
    result = invoke(commands, "--tool", "antigravity")
    assert result.returncode == 0, result.stderr
    assert "antigravity py-flow: 1 -> 2" in result.stdout
    assert "other" not in result.stdout
    assert invoke(commands, "--tool", "antigravity").returncode == 0
    assert (commands / "calls").read_text(encoding="utf-8").count("--force") == 1
    monkeypatch.setenv("FAIL_TOOL", "agy")
    failed = invoke(commands, "--tool", "antigravity")
    assert failed.returncode == 1
    assert failed.stderr.startswith("antigravity: ")


def test_antigravity_still_stale(
    commands: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("IMPORTED", "1")
    monkeypatch.setenv("STALE", "1")
    result = invoke(commands, "--tool", "antigravity")
    assert result.returncode == 1
    assert "antigravity: py-flow" in result.stderr
    assert "expected 2" in result.stderr


def test_antigravity_keeps_newer_import(
    commands: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("IMPORTED", "1")
    monkeypatch.setenv("AGY_VERSION", "10")
    result = invoke(commands, "--tool", "antigravity")
    assert result.returncode == 0, result.stderr
    assert "antigravity py-flow: 10 -> 10" in result.stdout
    assert "--force" not in (commands / "calls").read_text(encoding="utf-8")
