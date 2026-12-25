"""Read model labels against a simulated GitHub API."""

import json
from typing import TYPE_CHECKING

import pytest

from tests.test_pr_flow import pr_flow

if TYPE_CHECKING:
    from pathlib import Path

im = pr_flow.issue_models
remote = pr_flow.github_repo.Remote("github.com", "example", "orchard")


@pytest.mark.parametrize(
    ("labels", "status", "tier"),
    [
        ([], "missing", "balanced"),
        (["model:balanced"], "ready", "balanced"),
        (["Model:Strongest"], "ready", "strongest"),
        (["model:workhorse"], "legacy", "balanced"),
        (["model:balanced+plan"], "legacy", "balanced"),
        (["model:frontier"], "legacy", "strongest"),
        (["model:balanced", "model:strongest"], "conflict", "balanced"),
    ],
)
def test_label_selects_the_tier(
    monkeypatch: pytest.MonkeyPatch, labels: list[str], status: str, tier: str
) -> None:
    calls = []

    def api(args: list[str]) -> str:
        calls.append(args[-1])
        names = [{"name": name} for name in ["bug", *labels]]
        return json.dumps({"number": 1, "state": "open", "labels": names})

    monkeypatch.setattr(pr_flow.github_repo, "output", api)
    issue = im.read(remote, 1)
    assert (issue.status(), issue.tier) == (status, tier)
    assert len(calls) == 1
    assert calls[0].endswith("/issues/1")


@pytest.mark.parametrize("change", [{"state": "closed"}, {"pull_request": {}}])
def test_only_an_open_issue(
    monkeypatch: pytest.MonkeyPatch, change: dict[str, object]
) -> None:
    row = {"number": 1, "state": "open", "labels": []} | change
    monkeypatch.setattr(pr_flow.github_repo, "output", lambda _: json.dumps(row))
    with pytest.raises(im.models.ModelError, match="Expected open issue #1"):
        im.read(remote, 1)


def test_open_numbers_reads_every_page(monkeypatch: pytest.MonkeyPatch) -> None:
    def api(args: list[str]) -> str:
        assert "--paginate" in args
        assert "--slurp" in args
        return '[[{"number":1},{"pull_request":{}}],[{"number":2}]]'

    monkeypatch.setattr(pr_flow.github_repo, "output", api)
    assert im.open_numbers(remote) == [1, 2]


def test_rows_are_local(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def api(args: list[str]) -> str:
        pytest.fail(f"unexpected GitHub read: {args}")

    monkeypatch.setattr(pr_flow.github_repo, "output", api)
    path = tmp_path / ".agents/plans/1.md"
    path.parent.mkdir(parents=True)
    path.write_text("# Issue #1: Map\n", encoding="utf-8")
    assert im.rows(tmp_path, remote, "1,3")["issues"] == {
        "1": {"plan": "planned", "tier": None},
        "3": {"plan": "", "tier": None},
    }
