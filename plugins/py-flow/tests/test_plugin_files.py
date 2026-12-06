"""The plugin's files point at each other: wrappers, hooks and the marketplace."""

import json
import re
import shutil
import subprocess
import tomllib
from pathlib import Path

import pytest

PLUGIN = Path(__file__).parents[1]
REPO = PLUGIN.parents[1]
COMMANDS = {"pr-flow": "pr_flow.py", "py-check": "check.py", "py-usage": "usage.py"}


def test_every_command_has_both_wrappers() -> None:
    names = {path.name for path in (PLUGIN / "bin").iterdir()}

    assert names == {*COMMANDS, *(f"{name}.cmd" for name in COMMANDS)}


@pytest.mark.parametrize("name", sorted(COMMANDS))
def test_wrappers_run_an_existing_script(name: str) -> None:
    script = COMMANDS[name]
    shell = (PLUGIN / "bin" / name).read_bytes()
    batch = (PLUGIN / "bin" / f"{name}.cmd").read_text(encoding="utf-8")

    assert (PLUGIN / "scripts" / script).is_file()
    assert shell.startswith(b"#!/bin/sh\n")
    assert b"\r" not in shell
    assert f'"$(dirname "$0")/../scripts/{script}" "$@"' in shell.decode()
    assert f'"%~dp0..\\scripts\\{script}" %*' in batch
    for text in (shell.decode(), batch):
        # The scripts use 3.14 syntax.
        assert "uv run --no-project --python" in text
        assert ">=3.14" in text


@pytest.mark.parametrize("name", sorted(COMMANDS))
def test_shell_wrapper_is_executable_in_git(name: str) -> None:
    done = subprocess.run(
        ["git", "ls-files", "--stage", f"bin/{name}"],
        cwd=PLUGIN,
        capture_output=True,
        text=True,
        check=True,
    )

    assert done.stdout.startswith("100755 ")


@pytest.mark.skipif(shutil.which("sh") is None, reason="needs a POSIX shell")
@pytest.mark.parametrize("name", sorted(COMMANDS))
def test_shell_wrapper_runs(name: str) -> None:
    done = subprocess.run(
        ["sh", (PLUGIN / "bin" / name).as_posix(), "--help"],
        capture_output=True,
        text=True,
        check=False,
    )

    assert done.returncode == 0, done.stderr
    assert "usage:" in done.stdout


def test_hooks_run_existing_scripts() -> None:
    config = json.loads((PLUGIN / "hooks" / "hooks.json").read_text(encoding="utf-8"))
    commands = [
        hook["command"]
        for entries in config["hooks"].values()
        for entry in entries
        for hook in entry["hooks"]
    ]
    scripts = [
        re.search(r'"\$\{CLAUDE_PLUGIN_ROOT\}/(hooks/\w+\.py)"$', command)
        for command in commands
    ]

    assert len(commands) == 3
    assert all(match and (PLUGIN / match.group(1)).is_file() for match in scripts)
    assert all('--python ">=3.14"' in command for command in commands)


def test_template_hooks_run_unref() -> None:
    text = (PLUGIN / "templates" / "prek.toml").read_text(encoding="utf-8")
    hooks = {
        hook["id"]: hook
        for repo in tomllib.loads(text)["repos"]
        for hook in repo["hooks"]
    }

    assert hooks["unref"]["entry"] == "uv run unref"
    assert hooks["unref"]["types"] == ["python"]
    assert hooks["unref"]["pass_filenames"] is False


def test_marketplace_lists_the_plugins() -> None:
    path = REPO / ".claude-plugin" / "marketplace.json"
    market = json.loads(path.read_text(encoding="utf-8"))
    listed = {entry["name"]: entry["source"] for entry in market["plugins"]}

    assert market["name"] == "claude-mods"
    assert listed == {
        "gh-status": "./plugins/gh-status",
        "py-flow": "./plugins/py-flow",
    }
    for name, source in listed.items():
        manifest = REPO / source / ".claude-plugin" / "plugin.json"
        assert json.loads(manifest.read_text(encoding="utf-8"))["name"] == name
