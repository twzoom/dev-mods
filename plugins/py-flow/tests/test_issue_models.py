"""Guard label lifecycle and automatic/manual decisions against a simulated GitHub API."""

import json
from typing import TYPE_CHECKING, Any

import pytest

from tests.test_pr_flow import pr_flow

if TYPE_CHECKING:
    from pathlib import Path

im = pr_flow.issue_models
remote = pr_flow.github_repo.Remote("github.com", "example", "orchard")
BALANCED, PLAN, STRONG = im.CURRENT
AUTO = {"assess": "balanced", "planner": "yes", "created": False}


class Tracker:
    """Minimal paginated REST surface, including manual label events."""

    def __init__(self) -> None:
        """Start with an unrelated label and no model history."""
        self.labels = ["bug"]
        self.events: list[dict[str, Any]] = []
        self.comments: list[dict[str, Any]] = []
        self.body = "- [ ] Add trees"
        self.writes: list[str] = []
        self.intervene = False

    def edit(self, label: str, *, remove: bool = False) -> None:
        """Append the corresponding GitHub issue event."""
        if remove:
            self.labels.remove(label)
        else:
            self.labels.append(label)
        self.events.append(
            {
                "id": len(self.events) + 1,
                "event": "unlabeled" if remove else "labeled",
                "label": {"name": label},
                "actor": {"login": "me"},
            }
        )

    def api(self, args: list[str]) -> str:
        """Emulate only targeted operations and fail on anything else."""
        path = args[-1].split("?")[0]
        if "user" in args:
            return "me"
        if "-X" in args:
            self.write(args, path)
            return ""
        if path.endswith("/events"):
            return json.dumps([[], self.events])
        if path.endswith("/comments"):
            return json.dumps([self.comments])
        if path.endswith("/issues"):
            assert "--paginate" in args
            assert "--slurp" in args
            return '[[{"number":1},{"pull_request":{}}],[{"number":2}]]'
        assert path.endswith("/issues/1")
        return json.dumps(
            {
                "number": 1,
                "state": "open",
                "title": "Trees",
                "body": self.body,
                "labels": [{"name": n} for n in self.labels],
                "comments": len(self.comments),
            }
        )

    def write(self, args: list[str], path: str) -> None:
        """Keep a log so a rerun cannot silently write."""
        self.writes.append(path)
        if path.endswith("/labels"):
            self.edit(args[-2].split("=")[1])
            if self.intervene:
                self.edit(STRONG)
                self.edit(STRONG, remove=True)
        elif "/labels/" in path:
            self.edit(path.rsplit("/", 1)[1], remove=True)
        else:
            assert path.endswith(("/comments", "/comments/9"))
            self.comments = [
                {
                    "id": 9,
                    "body": args[-2].removeprefix("body="),
                    "author_association": "OWNER",
                    "issue_url": "https://example.invalid/issues/1",
                }
            ]


@pytest.fixture
def tracker(monkeypatch: pytest.MonkeyPatch) -> Tracker:
    fake = Tracker()
    monkeypatch.setattr(pr_flow.github_repo, "output", fake.api)
    return fake


def current() -> im.Issue:
    """Read the current snapshot."""
    return im.read(remote, 1)


@pytest.mark.parametrize(
    ("old", "expected"),
    [
        ("", PLAN),
        ("model:workhorse", PLAN),
        ("model:frontier", STRONG),
        (BALANCED, BALANCED),
    ],
)
def test_migrate_open_issues(tracker: Tracker, old: str, expected: str) -> None:
    assert im.open_numbers(remote) == [1, 2]
    if old:
        tracker.edit(old)
    assert im.assess(remote, current(), AUTO) == expected
    assert tracker.labels == ["bug", expected]
    assert current().manual == bool(old)
    tracker.writes.clear()
    assert im.assess(remote, current(), AUTO) == "unchanged"
    assert not tracker.writes
    assert current().planner() is True
    assert len(tracker.comments) == 1


def test_preserve_manual_edits(tracker: Tracker) -> None:
    tracker.edit(PLAN)
    im.assess(remote, current(), AUTO | {"created": True})
    assert not current().manual
    tracker.edit(PLAN, remove=True)
    tracker.edit(PLAN)
    assert current().manual
    im.assess(remote, current(), AUTO | {"assess": "strongest"})
    assert current().label == PLAN
    assert current().manual
    tracker.edit(PLAN, remove=True)
    with pytest.raises(im.models.ModelError, match="Select exactly"):
        im.assess(remote, current(), AUTO)


def test_reassess_requirements(tracker: Tracker) -> None:
    im.assess(remote, current(), AUTO)
    tracker.body = "- [x] Add trees"
    tracker.comments.extend(
        [
            {"author_association": "OWNER", "body": "Thanks"},
            {"author_association": "NONE", "body": "## Owner decisions\nChange it"},
        ]
    )
    assert current().status() == "ready"
    tracker.comments.append(
        {"author_association": "OWNER", "body": "## Owner decisions\nAdd a migration"}
    )
    assert current().status() == "changed"
    tracker.comments.pop()
    tracker.body = "Debug a race"
    assert current().status() == "changed"
    im.assess(remote, current(), AUTO | {"assess": "strongest", "planner": "no"})
    assert current().label == STRONG
    assert not current().manual
    assert current().planner() is False


def test_race(tracker: Tracker) -> None:
    tracker.edit("model:workhorse")
    snapshot = current()
    tracker.body = "Revised"
    with pytest.raises(im.models.ModelError, match="changed"):
        im.assess(remote, snapshot, AUTO)
    assert not tracker.writes
    tracker.intervene = True
    with pytest.raises(im.models.ModelError, match="Concurrent"):
        im.assess(remote, current(), AUTO)
    assert current().status() == "interrupted"
    assert "model:workhorse" in tracker.labels
    assert current().record["pending"]
    with pytest.raises(im.models.ModelError, match="newer edits"):
        im.assess(remote, current(), AUTO)


def test_manual_strongest_and_approved_plan(tmp_path: Path, tracker: Tracker) -> None:
    tracker.edit(STRONG)
    im.assess(remote, current(), AUTO | {"planner": "no"})
    tracker.body = "Multiple commits"
    im.assess(remote, current(), AUTO)
    assert current().manual
    assert current().planner()
    assert current().label == STRONG
    path = tmp_path / ".agents/plans/1.md"
    path.parent.mkdir(parents=True)
    path.write_text("Status: approved at 1234567\n", encoding="utf-8")
    assert im.rows(tmp_path, remote, "1")["issues"]["1"]["plan"] == "approved"


@pytest.mark.parametrize("text", ["not json", '{"label": 1}'])
def test_broken_record_holds_up_only_the_assessment(
    tracker: Tracker, text: str
) -> None:
    tracker.edit(STRONG)
    tracker.comments = [
        {
            "id": 9,
            "author_association": "OWNER",
            "body": f"{im.MARKER}{text} -->",
        }
    ]
    assert current().tier == "strongest"
    with pytest.raises(im.models.ModelError, match="Invalid managed"):
        im.assess(remote, current(), AUTO)
    assert not tracker.writes


def test_rows_read_only_shown_issues(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    record = {"label": PLAN, "auto": True, "planner": True, "event": 1, "digest": "d"}
    managed = {
        "id": 9,
        "author_association": "OWNER",
        "body": f"{im.MARKER}{json.dumps(record)} -->",
    }
    calls = []

    def api(args: list[str]) -> str:
        calls.append(args[-1].split("?")[0])
        if args[-1].startswith(f"repos/{remote.owner}/{remote.name}/issues/1/"):
            return json.dumps([[{"body": "Thanks"}] * 100, [managed]])
        return json.dumps([[managed, managed]])

    monkeypatch.setattr(pr_flow.github_repo, "output", api)
    for _ in range(2):
        issues = im.rows(tmp_path, remote, "1,3")["issues"]
        assert issues["1"]["label"] == PLAN
        assert issues["1"]["planner"] is True
        assert "label" not in issues["3"]
    base = f"repos/{remote.owner}/{remote.name}/issues"
    assert calls == [f"{base}/1/comments", f"{base}/3/comments"] * 2


@pytest.mark.parametrize("stop", [1, 2, 3])
def test_interrupted_change(
    tracker: Tracker, stop: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    tracker.edit("model:workhorse")
    original = tracker.write

    def interrupt(args: list[str], path: str) -> None:
        original(args, path)
        if len(tracker.writes) == stop:
            raise TimeoutError

    monkeypatch.setattr(tracker, "write", interrupt)
    with pytest.raises(TimeoutError):
        im.assess(remote, current(), AUTO)
    assert current().status() == "interrupted"
    assert im.assess(remote, current(), AUTO) == PLAN
    assert current().status() == "ready"
    assert tracker.labels == ["bug", PLAN]
    assert current().manual
