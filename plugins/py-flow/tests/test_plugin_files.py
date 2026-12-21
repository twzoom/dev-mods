"""The plugin's files point at each other: wrappers, hooks and the marketplace."""

import json
import os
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


def test_codex_registration() -> None:
    codex, claude = (
        json.loads((PLUGIN / f".{host}-plugin/plugin.json").read_text(encoding="utf-8"))
        for host in ("codex", "claude")
    )
    assert codex["version"] == claude["version"]
    assert codex["hooks"] == "./hooks/hooks.json"
    role = tomllib.loads(
        (PLUGIN / "agents/py_flow_reviewer.toml").read_text(encoding="utf-8")
    )
    assert role["name"] == "py_flow_reviewer"
    assert "agents/reviewer.md" in role["developer_instructions"]
    assert "--no-fix" in role["developer_instructions"]
    research = tomllib.loads(
        (PLUGIN / "agents/py_flow_researcher.toml").read_text(encoding="utf-8")
    )
    assert research["name"] == "py_flow_researcher"
    assert research["sandbox_mode"] == "read-only"
    assert "agents/researcher.md" in research["developer_instructions"]
    planner = tomllib.loads(
        (PLUGIN / "agents/py_flow_planner.toml").read_text(encoding="utf-8")
    )
    assert planner["name"] == "py_flow_planner"
    assert "agents/planner.md" in planner["developer_instructions"]
    for profile in (planner, role, research):
        assert {"model", "model_reasoning_effort"}.isdisjoint(profile)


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


def test_template_hooks_check_changed_files() -> None:
    templates = PLUGIN / "templates"
    text = (templates / "prek.toml").read_text(encoding="utf-8")
    hooks = [x for repo in tomllib.loads(text)["repos"] for x in repo["hooks"]]
    ci = (templates / "ci.yml").read_text(encoding="utf-8")

    assert {x["id"] for x in hooks} == {"ruff-check", "ruff-format", "typos"}
    assert all(x.get("pass_filenames", True) for x in hooks)
    assert "run: uv run pyrefly check" in ci
    assert "run: uv run unref" in ci


def test_marketplace_lists_the_plugins() -> None:
    path = REPO / ".claude-plugin" / "marketplace.json"
    market = json.loads(path.read_text(encoding="utf-8"))
    listed = {entry["name"]: entry["source"] for entry in market["plugins"]}

    assert market["name"] == "claude-mods"
    assert listed == {
        "agent-events": "./plugins/agent-events",
        "gh-status": "./plugins/gh-status",
        "py-flow": "./plugins/py-flow",
    }
    for name, source in listed.items():
        manifest = REPO / source / ".claude-plugin" / "plugin.json"
        assert json.loads(manifest.read_text(encoding="utf-8"))["name"] == name


def test_agent_events_versions_match() -> None:
    codex, claude = (
        json.loads(
            (REPO / f"plugins/agent-events/.{host}-plugin/plugin.json").read_text(
                encoding="utf-8"
            )
        )
        for host in ("codex", "claude")
    )
    assert codex["version"] == claude["version"]
    assert codex["hooks"] == "./hooks/codex.json"


def _activation_shells() -> list[str]:
    if os.name != "nt":
        return [name for name in ("bash", "zsh") if shutil.which(name)]
    # System32/bash.exe launches WSL, even on runners without a distribution.
    git = shutil.which("git")
    assert git
    bash = Path(git).parent.parent / "bin" / "bash.exe"
    return ["powershell", str(bash)] if bash.is_file() else ["powershell"]


@pytest.mark.parametrize("shell", _activation_shells())
def test_activate_twice_from_another_checkout(tmp_path: Path, shell: str) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    if shell == "powershell":
        script = """
        . "$env:PLUGIN_ROOT/activate.ps1"
        $first = $env:PATH
        . "$env:PLUGIN_ROOT/activate.ps1"
        if ($first -ne $env:PATH) { exit 1 }
        foreach ($name in 'pr-flow','py-check') {
            if ((Get-Command $name).Source -ne "$env:PLUGIN_ROOT\\bin\\$name.cmd") { exit 1 }
            & $name --help
            if ($LASTEXITCODE) { exit 1 }
        }
        """
        args = [shell, "-NoProfile", "-Command", script]
    else:
        script = """
        set -e
        if command -v cygpath >/dev/null; then set -- "$(cygpath -u "$1")"; fi
        . "$1/activate.sh" "$1"
        mkdir competing
        cp "$1/bin/pr-flow" "$1/bin/py-check" competing/
        PATH="$PWD/competing:$PATH"
        . "$1/activate.sh" "$1"
        first=$PATH
        . "$1/activate.sh" "$1"
        test "$first" = "$PATH" || { echo "PATH changed on repeat" >&2; exit 1; }
        for name in pr-flow py-check; do
            resolved=$(command -v "$name") || { echo "Missing $name" >&2; exit 1; }
            test "$resolved" = "$1/bin/$name" || { echo "Found $resolved" >&2; exit 1; }
            "$name" --help
        done
        """
        args = [shell, "-c", script, "test", PLUGIN.as_posix()]
    result = subprocess.run(
        args,
        env={**os.environ, "PLUGIN_ROOT": str(PLUGIN)},
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr or result.stdout
    assert result.stdout.count("usage:") == 2


def test_standalone_install(tmp_path: Path) -> None:
    root = shutil.copytree(PLUGIN, tmp_path / "skills" / "py-flow")
    skills = list(root.glob("skills/*/SKILL.md"))
    assert {skill.parent.name for skill in skills} == {
        "init",
        "issue-creation",
        "issue-plan",
        "issue-work",
        "pr-creation",
    }
    for skill in skills:
        assert "../../PORTABILITY.md" in skill.read_text(encoding="utf-8")
        assert (skill.parent / "../../PORTABILITY.md").is_file()
    assert (root / "agents/planner.md").is_file()
    assert (root / "agents/reviewer.md").is_file()
    assert (root / "skills/issue-work/plan.md").is_file()
