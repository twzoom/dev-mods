"""Exercise installed py-flow files from an unrelated disposable checkout."""

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).parents[3]
SKILLS = {"init", "issue-creation", "issue-plan", "issue-work", "pr-creation"}


@pytest.mark.parametrize(
    "layout", ["claude", "codex", "standalone", "live-claude", "live-codex"]
)
def test_installation(tmp_path: Path, layout: str) -> None:
    host = layout.removeprefix("live-")
    home = tmp_path / "empty home"
    project = tmp_path / "sample project"
    project.mkdir()
    (home / ".codex").mkdir(parents=True)
    env = dict(
        os.environ,
        HOME=str(home),
        USERPROFILE=str(home),
        CLAUDE_CONFIG_DIR=str(home / ".claude"),
        CODEX_HOME=str(home / ".codex"),
        PYTHONPATH="",
        PYTHONUTF8="1",
    )

    def run(*args: str) -> str:
        result = subprocess.run(
            args,
            cwd=project,
            env=env,
            capture_output=True,
            encoding="utf-8",
            timeout=90,
            check=False,
        )
        assert result.returncode == 0, result.stderr
        return result.stdout

    marketplace = json.loads(
        (ROOT / ".claude-plugin/marketplace.json").read_text(encoding="utf-8")
    )
    source = ROOT / next(
        p["source"] for p in marketplace["plugins"] if p["name"] == "py-flow"
    )
    if host == "standalone":
        discovery = home / ".codex/skills"
        installed = discovery / "py-flow"
    else:
        manifest = Path(f".{host}-plugin/plugin.json")
        version = json.loads((source / manifest).read_text(encoding="utf-8"))["version"]
        installed = home / f".{host}/plugins/cache/claude-mods/py-flow" / version
        discovery = installed / "skills"
        if layout.startswith("live-"):
            if os.environ.get(f"PY_FLOW_TEST_{host.upper()}") != "1":
                pytest.skip(f"{host} CLI installation requires explicit opt-in")
            run(host, "plugin", "marketplace", "add", str(ROOT))
            run(
                host,
                "plugin",
                "install" if host == "claude" else "add",
                "py-flow@claude-mods",
            )

    if not layout.startswith("live-"):
        shutil.copytree(source, installed, ignore=shutil.ignore_patterns("__pycache__"))
    if host == "codex":
        metadata = json.loads(
            (installed / ".codex-plugin/plugin.json").read_text(encoding="utf-8")
        )
        discovery = installed / metadata["skills"]
        assert discovery == installed / "skills"
    assert (installed / "PORTABILITY.md").is_file()
    files = list(discovery.rglob("SKILL.md"))
    assert sorted(path.parent.name for path in files) == sorted(SKILLS)
    for path in files:
        lines = path.read_text(encoding="utf-8").splitlines()
        assert lines[0] == "---"
        front = lines[1 : lines.index("---", 1)]
        assert f"name: {path.parent.name}" in front
        assert any(
            line.startswith("description: ")
            and line.removeprefix("description:").strip()
            for line in front
        )

    run("git", "init", "-q")
    suffix = ".cmd" if os.name == "nt" else ""
    for command in ("pr-flow", "py-check", "py-usage"):
        wrapper = installed / "bin" / (command + suffix)
        assert "usage:" in run(str(wrapper), "--help")
    for base in (".claude", ".agents"):
        (project / base).mkdir()
        (project / base / "workflow.md").write_text("# Rules", encoding="utf-8")
        paths = json.loads(
            run(str(installed / "bin" / ("pr-flow" + suffix)), "paths", "51")
        )
        assert paths["rules"] == f"{base}/workflow.md"
        assert paths["plan"] == f"{base}/plans/51.md"
        assert paths["worktree"] == f"{base}/worktrees/51"
        (project / base / "workflow.md").unlink()
