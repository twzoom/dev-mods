"""The merge workflow template: its script runs here with `gh` answering raw JSON."""

import json
import runpy
import subprocess
import textwrap
import time
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable

TEMPLATE = Path(__file__).parents[1] / "templates" / "merge.yml"
SHA = "a" * 40


def script() -> str:
    """Return the Python program of the template's one step."""
    _, _, body = TEMPLATE.read_text(encoding="utf-8").partition("        run: |\n")
    return textwrap.dedent(body)


def check(conclusion: str = "SUCCESS", status: str = "COMPLETED") -> dict[str, str]:
    return {"__typename": "CheckRun", "status": status, "conclusion": conclusion}


def pr(**changes: object) -> dict[str, object]:
    return {
        "number": 12,
        "headRefOid": SHA,
        "baseRefName": "main",
        "isCrossRepository": False,
        "labels": [{"name": "merge:auto"}],
        "statusCheckRollup": [check()],
        "closingIssuesReferences": [],
    } | changes


class Gh:
    """Answer `gh`: each `pr list` takes the next snapshot, the last one repeating."""

    def __init__(self, *snapshots: list[dict[str, object]]) -> None:
        """Start on the first snapshot, `main` contained and no step failing."""
        self.snapshots = list(snapshots)
        self.behind: object = 0
        self.failing = ""
        self.raw = ""
        self.calls: list[list[str]] = []

    def __call__(
        self, args: list[str], **_: object
    ) -> subprocess.CompletedProcess[str]:
        """Record the command and answer it."""
        self.calls.append(args)
        step = args[1] if args[1] == "api" else args[2]
        if step == self.failing:
            return subprocess.CompletedProcess(args, 1, "", "HTTP 502\n")
        out = ""
        if step == "list":
            take = self.snapshots.pop if len(self.snapshots) > 1 else None
            out = self.raw or json.dumps(take(0) if take else self.snapshots[0])
        elif step == "api":
            out = json.dumps({"behind_by": self.behind})
        return subprocess.CompletedProcess(args, 0, out, "")

    def merged(self) -> bool:
        """Return whether a merge was asked for."""
        return any(call[1:3] == ["pr", "merge"] for call in self.calls)


@pytest.fixture
def run_merge(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Callable[[Gh], int]:
    """Run the template's script against the stub; return its exit code."""
    env = {
        "GITHUB_SERVER_URL": "https://github.com",
        "GH_HOST": "",
        "GH_REPO": "example/repo",
        "BRANCH": "issue/7-thing",
        "SHA": SHA,
    }
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    clock = iter(range(0, 100_000, 100))
    monkeypatch.setattr(time, "monotonic", lambda: float(next(clock)))
    monkeypatch.setattr(time, "sleep", lambda _: None)

    def _run(gh: Gh) -> int:
        monkeypatch.setattr(subprocess, "run", gh)
        program = tmp_path / "merge_step.py"
        program.write_text(script(), encoding="utf-8")
        try:
            runpy.run_path(str(program))
        except SystemExit as stopped:
            return int(stopped.code or 0)
        return 0

    return _run


@pytest.mark.parametrize(
    "snapshots",
    [
        [[pr()]],
        [[pr(statusCheckRollup=[check("SKIPPED"), check("NEUTRAL")])]],
        [[pr(statusCheckRollup=[check("", "IN_PROGRESS")])], [pr()]],
        [
            [
                pr(
                    statusCheckRollup=[
                        {"__typename": "StatusContext", "state": "PENDING"}
                    ]
                )
            ],
            [
                pr(
                    statusCheckRollup=[
                        {"__typename": "StatusContext", "state": "SUCCESS"}
                    ]
                )
            ],
        ],
        [[pr(), pr(number=13, isCrossRepository=True)]],
    ],
)
def test_merges(
    run_merge: Callable[[Gh], int], snapshots: list[list[dict[str, object]]]
) -> None:
    gh = Gh(*snapshots)
    assert run_merge(gh) == 0
    merge = ["gh", "pr", "merge", "12", "--squash", "--match-head-commit", SHA]
    assert gh.calls[-1] == merge
    assert ["gh", "api", f"repos/example/repo/compare/main...{SHA}"] in gh.calls


PENDING = pr(statusCheckRollup=[check("", "QUEUED")])


@pytest.mark.parametrize(
    ("snapshots", "code"),
    [
        ([[pr(headRefOid="b" * 40)]], 0),
        ([[PENDING], [pr(headRefOid="b" * 40)]], 0),
        ([[PENDING], [pr(labels=[{"name": "merge:manual"}])]], 0),
        ([[pr(labels=[{"name": "merge:manual"}])]], 0),
        ([[pr(labels=[{"name": "merge:auto"}, {"name": "merge:manual"}])]], 0),
        ([[pr(labels=[])]], 0),
        ([[]], 0),
        ([[pr(isCrossRepository=True)]], 0),
        ([[pr(baseRefName="issue/6-base")]], 1),
        ([[pr(statusCheckRollup=[check(), check("FAILURE")])]], 1),
        ([[pr(statusCheckRollup=[check("CANCELLED")])]], 1),
        ([[PENDING]], 1),
        ([[pr(statusCheckRollup=[])]], 1),
        ([[pr(statusCheckRollup=None)]], 1),
        ([[pr(statusCheckRollup=[check("BRAND_NEW")])]], 1),
        ([[pr(statusCheckRollup=[check("", "BRAND_NEW")])]], 1),
        ([[pr(statusCheckRollup=[{"__typename": "Other"}])]], 1),
        ([[pr(statusCheckRollup=["text"])]], 1),
        ([[pr(statusCheckRollup=[check()] * 100)]], 1),
        ([[pr(), pr(number=13)]], 1),
    ],
)
def test_leaves_open(
    run_merge: Callable[[Gh], int],
    snapshots: list[list[dict[str, object]]],
    code: int,
) -> None:
    gh = Gh(*snapshots)
    assert run_merge(gh) == code
    assert not gh.merged()


@pytest.mark.parametrize("behind", [1, None, "0"])
def test_leaves_a_head_behind_main_open(
    run_merge: Callable[[Gh], int], behind: object
) -> None:
    gh = Gh([pr()])
    gh.behind = behind
    assert run_merge(gh) == 1
    assert not gh.merged()


@pytest.mark.parametrize("step", ["list", "api", "merge"])
def test_a_gh_error_is_one_error_line(
    run_merge: Callable[[Gh], int],
    capsys: pytest.CaptureFixture[str],
    step: str,
) -> None:
    gh = Gh([pr()])
    gh.failing = step
    assert run_merge(gh) == 1
    assert gh.merged() is (step == "merge")
    lines = capsys.readouterr().out.splitlines()
    assert len(lines) == 1
    assert lines[0].startswith("::error::not merged: ")


def test_unreadable_json_leaves_the_pr_open(run_merge: Callable[[Gh], int]) -> None:
    gh = Gh([pr()])
    gh.raw = "<html>"
    assert run_merge(gh) == 1
    assert not gh.merged()


ISSUES = [f"https://github.com/example/repo/issues/{n}" for n in (7, 8)]
CLOSING = pr(closingIssuesReferences=[{"url": url} for url in ISSUES])


@pytest.mark.parametrize("failing", ["", "close"])
def test_closes_the_issues_after_the_merge(
    run_merge: Callable[[Gh], int],
    capsys: pytest.CaptureFixture[str],
    failing: str,
) -> None:
    gh = Gh([CLOSING])
    gh.failing = failing
    assert run_merge(gh) == 0
    closes = [["gh", "issue", "close", x, "--reason", "completed"] for x in ISSUES]
    assert gh.calls[-3][1:3] == ["pr", "merge"]
    assert gh.calls[-2:] == closes
    warned = [f"::warning::{x} not closed: HTTP 502" for x in ISSUES]
    assert capsys.readouterr().out.splitlines()[1:] == (warned if failing else [])


def test_a_failed_merge_closes_nothing(run_merge: Callable[[Gh], int]) -> None:
    gh = Gh([CLOSING])
    gh.failing = "merge"
    assert run_merge(gh) == 1
    assert not any(call[1:3] == ["issue", "close"] for call in gh.calls)


def test_template_is_safe() -> None:
    text = TEMPLATE.read_text(encoding="utf-8")
    assert "${{" not in script()
    assert "- uses:" not in text  # nothing is checked out, no third-party action
    assert "GH_REPO: ${{ github.repository }}" in text
    assert 'os.environ["GH_HOST"]' in script()
    assert "workflows: [CI]" in text
    assert "github.event.workflow_run.conclusion == 'success'" in text
    assert "github.event.workflow_run.event == 'pull_request'" in text
    assert (
        "github.event.workflow_run.head_repository.full_name == github.repository"
        in text
    )
    assert "queue: max" in text
    assert "  actions: read" in text  # without it, `gh pr list` fails in a private repo
