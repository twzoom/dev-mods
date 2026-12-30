"""The CI template and this repository's CI: their change scripts run on a real repository."""

import json
import runpy
import subprocess
import textwrap
from pathlib import Path

import pytest
import yaml

PLUGIN = Path(__file__).parents[1]
REPO = PLUGIN.parents[1]
TEMPLATE = PLUGIN / "templates" / "ci.yml"
WORKFLOWS = REPO / ".github" / "workflows"


def script(workflow: Path) -> str:
    """Return the Python program of the workflow's first `shell: python` step."""
    text = workflow.read_text(encoding="utf-8")
    body = text.partition("shell: python\n        run: |\n")[2]
    lines = []
    for line in body.splitlines():
        if line and not line.startswith(" " * 10):
            break
        lines.append(line)
    return textwrap.dedent("\n".join(lines))


def git(repo: Path, *args: str) -> None:
    identity = ("-c", "user.name=t", "-c", "user.email=t@example.org")
    subprocess.run(
        ["git", "-C", str(repo), *identity, "-c", "commit.gpgsign=false", *args],
        check=True,
        capture_output=True,
    )


def output(
    workflow: Path,
    repo: Path,
    monkeypatch: pytest.MonkeyPatch,
    changes: list[str],
    renames: tuple[tuple[str, str], ...] = (),
) -> str:
    """Commit `changes`, run the script there and return the step's output line."""
    repo.mkdir(exist_ok=True)
    git(repo, "init", "-q")
    for old, _ in renames:
        (repo / old).write_text("same content\n" * 20, encoding="utf-8")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "--allow-empty", "-m", "base")
    for old, new in renames:
        (repo / new).parent.mkdir(parents=True, exist_ok=True)
        (repo / old).rename(repo / new)
    for name in changes:
        (repo / name).parent.mkdir(parents=True, exist_ok=True)
        (repo / name).write_text("x", encoding="utf-8")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "--allow-empty", "-m", "change")
    result = repo.parent / f"{repo.name}.out"
    monkeypatch.setenv("GITHUB_OUTPUT", str(result))
    monkeypatch.chdir(repo)
    program = repo.parent / f"{repo.name}_step.py"
    program.write_text(script(workflow), encoding="utf-8")
    runpy.run_path(str(program))
    return result.read_text(encoding="utf-8").strip()


@pytest.mark.parametrize(
    ("changes", "docs_only"),
    [
        (["README.md", "docs/a/b.png", "LICENSE", "skills/x/SKILL.md"], True),
        (["docs/é.svg"], True),
        (["docs/conf.py"], False),
        (["README.md", "src/a.py"], False),
        (["logo.png"], False),
        ([], False),
    ],
)
def test_docs_only(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    changes: list[str],
    *,
    docs_only: bool,
) -> None:
    line = output(TEMPLATE, tmp_path / "repo", monkeypatch, changes)
    assert line == f"docs_only={str(docs_only).lower()}"


def test_a_rename_from_code_is_not_docs_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    renames = (("tool.py", "tool.md"),)
    line = output(TEMPLATE, tmp_path / "repo", monkeypatch, [], renames)
    assert line == "docs_only=false"


def test_ci_template() -> None:
    text = TEMPLATE.read_text(encoding="utf-8")
    assert "cancel-in-progress: true" in text
    assert "group: ci-${{ github.event.pull_request.number }}" in text
    assert "paths-ignore:" not in text
    assert 'uv run pytest -m "slow or not slow" -n auto' in text
    assert text.count("if: steps.changes.outputs.docs_only != 'true'") == 3


BOTH = ["windows-latest", "macos-26-intel"]


@pytest.mark.parametrize(
    ("changes", "systems"),
    [
        (
            ["README.md", "plugins/py-flow/skills/x/SKILL.md", "LICENSE"],
            ["ubuntu-latest"],
        ),
        (["plugins/py-flow/scripts/a.py"], BOTH),
        (["plugins/py-flow/hooks/hooks.json"], BOTH),
        (["plugins/py-flow/bin/pr-flow"], BOTH),
        (["setup/bootstrap.py"], BOTH),
        (["README.md", "setup/statusline.py"], BOTH),
        ([], BOTH),
    ],
)
def test_repository_os(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    changes: list[str],
    systems: list[str],
) -> None:
    line = output(WORKFLOWS / "ci.yml", tmp_path / "repo", monkeypatch, changes)
    values = dict(item.split("=", 1) for item in line.splitlines())
    assert json.loads(values["os"]) == systems


@pytest.mark.parametrize(
    ("changes", "renames", "expected"),
    [
        (["dashboard/server/a.ts"], (), "true"),
        (["plugins/gh-status/hooks/gh.ts"], (), "true"),
        (["plugins/py-flow/scripts/a.py"], (), "true"),
        (["setup/trust-hooks.ts"], (), "true"),
        ([], (), "true"),
        (["dashboard/AGENTS.md"], (), "false"),
        (["README.md"], (), "false"),
        (["setup/bootstrap.py"], (), "false"),
        ([], (("dashboard.py", "dashboard/main.py"),), "true"),
        ([], (("dashboard/main.py", "main.py"),), "true"),
    ],
)
def test_dashboard_changes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    changes: list[str],
    renames: tuple[tuple[str, str], ...],
    expected: str,
) -> None:
    for old, _ in renames:
        (tmp_path / "repo" / old).parent.mkdir(parents=True, exist_ok=True)
    line = output(
        WORKFLOWS / "ci.yml", tmp_path / "repo", monkeypatch, changes, renames
    )
    values = dict(item.split("=", 1) for item in line.splitlines())
    assert values["dashboard"] == expected


@pytest.mark.parametrize(
    "path",
    sorted(p for p in WORKFLOWS.iterdir() if p.suffix.lower() in {".yml", ".yaml"}),
    ids=lambda path: path.name,
)
def test_no_pull_request_target(path: Path) -> None:
    workflow = yaml.safe_load(path.read_text(encoding="utf-8"))
    # PyYAML reads an unquoted "on" as True under YAML 1.1.
    events = workflow["on" if "on" in workflow else True]
    assert "pull_request_target" not in events


def test_merge_requires_same_repository() -> None:
    text = (WORKFLOWS / "merge.yml").read_text(encoding="utf-8")
    condition = yaml.safe_load(text)["jobs"]["merge"]["if"]
    # Pin the conjunction so an OR cannot make the repository check optional.
    assert " ".join(condition.split()) == (
        "github.event.workflow_run.conclusion == 'success' && "
        "github.event.workflow_run.event == 'pull_request' && "
        "github.event.workflow_run.head_repository.full_name == github.repository"
    )


def test_repository_merge_workflow() -> None:
    template = (PLUGIN / "templates" / "merge.yml").read_text(encoding="utf-8")
    assert (WORKFLOWS / "merge.yml").read_text(encoding="utf-8") == template
