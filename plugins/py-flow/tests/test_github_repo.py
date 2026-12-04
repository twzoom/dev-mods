"""Tests for the origin host and the optional issue statuses of the scripted PR flow."""

import json
import subprocess
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

import pytest

from tests.test_pr_flow import pr_flow
from tests.test_pr_flow_merge import Fake

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

github = pr_flow.github_repo
Remote = github.Remote
ENTERPRISE = "git.example.invalid"
WITH = '{"number": 7, "status": null}'
WITHOUT = '{"number": 7}'


@pytest.mark.parametrize(
    ("url", "host"),
    [
        ("https://github.com/own/repo.git", "github.com"),
        ("https://github.com/own/repo", "github.com"),
        (f"https://{ENTERPRISE}/own/repo.git/", ENTERPRISE),
        (f"https://user@{ENTERPRISE}:8443/own/repo.git", ENTERPRISE),
        (f"ssh://git@{ENTERPRISE}:2222/own/repo.git", ENTERPRISE),
        (f"git@{ENTERPRISE}:own/repo.git", ENTERPRISE),
        (f"{ENTERPRISE}:own/repo", ENTERPRISE),
        ("ssh://git@ssh.github.com:443/own/repo.git", "github.com"),
    ],
)
def test_parse_remote(url: str, host: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(github, "ssh_host", lambda name: name)
    assert github.parse_remote(url) == Remote(host, "own", "repo")


@pytest.mark.parametrize(
    "url",
    [
        "",
        "C:/dir/repo",
        "C:\\dir\\repo",
        "/srv/git/own/repo.git",
        "../own/repo",
        "file:///srv/own/repo",
        "https://github.com/repo",
        "https://github.com/group/own/repo",
        "git@-option:own/repo",
    ],
)
def test_parse_remote_refuses_what_is_no_github_repository(url: str) -> None:
    with pytest.raises(github.RepoError, match="not a GitHub repository URL"):
        github.parse_remote(url)


@pytest.mark.parametrize(
    ("returncode", "out", "host"),
    [
        (0, f"user git\nhostname {ENTERPRISE}\nport 22\n", ENTERPRISE),
        (255, "", "work-alias"),
    ],
)
def test_parse_remote_resolves_an_ssh_alias(
    monkeypatch: pytest.MonkeyPatch, returncode: int, out: str, host: str
) -> None:
    calls: list[list[str]] = []

    def ssh(args: list[str], **_: object) -> subprocess.CompletedProcess[str]:
        calls.append(args)
        return subprocess.CompletedProcess(args, returncode, out, "")

    monkeypatch.setattr(github.subprocess, "run", ssh)
    assert github.parse_remote("git@work-alias:own/repo.git").host == host
    assert calls == [["ssh", "-G", "work-alias"]]


def test_ssh_host_without_ssh_keeps_the_name(monkeypatch: pytest.MonkeyPatch) -> None:
    def missing(*_args: object, **_kwargs: object) -> None:
        raise FileNotFoundError

    monkeypatch.setattr(github.subprocess, "run", missing)
    assert github.ssh_host("work-alias") == "work-alias"


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture
def fake(root: Path, monkeypatch: pytest.MonkeyPatch) -> Fake:
    stub = Fake(root)
    stub.on("remote get-url origin", out=f"https://{ENTERPRISE}/own/repo.git\n")
    stub.on(f"gh api --hostname {ENTERPRISE} repos/", out=WITH)
    monkeypatch.setattr(pr_flow.subprocess, "run", stub)
    return stub


@pytest.fixture
def status(capsys: pytest.CaptureFixture[str]) -> Callable[[], str]:
    def _status() -> str:
        assert pr_flow.main(["status", "7", "backlog"]) == 0
        return capsys.readouterr().out.strip()

    return _status


def questions(fake: Fake) -> int:
    return sum(f"--hostname {ENTERPRISE} repos/" in call for call in fake.calls)


def cache(root: Path) -> dict[str, object]:
    path = root / "common" / "pr-flow-statuses.json"
    return json.loads(path.read_text(encoding="utf-8"))


def age_cache(root: Path, days: int) -> None:
    data = cache(root)
    data["checked"] = (datetime.now(UTC) - timedelta(days=days)).isoformat()
    path = root / "common" / "pr-flow-statuses.json"
    path.write_text(json.dumps(data), encoding="utf-8")


def test_status_calls_target_origin_host(fake: Fake, status: Callable[[], str]) -> None:
    assert status() == "#7: status Backlog"
    api = f"gh api --hostname {ENTERPRISE}"
    issue = "repos/own/repo/issues/7"
    calls = [call for call in fake.calls if call.startswith("gh api")]
    assert calls == [
        f"{api} {issue}",
        f"{api} --method PATCH -f status=Backlog --silent {issue}",
    ]


def test_statuses_available_is_cached_for_good(
    root: Path, fake: Fake, status: Callable[[], str]
) -> None:
    status()
    age_cache(root, days=400)
    status()
    assert questions(fake) == 1
    assert cache(root)["repo"] == f"{ENTERPRISE}/own/repo"


def test_statuses_unavailable_is_asked_again_after_a_week(
    root: Path, fake: Fake, status: Callable[[], str]
) -> None:
    fake.on(f"--hostname {ENTERPRISE} repos/", out=WITHOUT)
    status()
    age_cache(root, days=6)
    status()
    assert questions(fake) == 1
    age_cache(root, days=8)
    # Said once per repository, also after asking again.
    assert status() == "#7: no status set (open/closed only)"
    assert questions(fake) == 2
    assert not fake.ran("--method")
    fake.on(f"--hostname {ENTERPRISE} repos/", out=WITH)
    age_cache(root, days=8)
    assert status() == "#7: status Backlog"


def test_statuses_cache_of_another_repository_is_ignored(
    fake: Fake, status: Callable[[], str]
) -> None:
    status()
    fake.on("remote get-url origin", out=f"https://{ENTERPRISE}/own/other.git\n")
    status()
    assert questions(fake) == 2


@pytest.mark.parametrize(
    ("answer", "error"),
    [
        ((1, ""), "set status failed: HTTP 404"),
        ((0, "<html>"), "set status failed: unreadable answer for issue #7"),
        ((0, "{}"), "set status failed: unexpected answer for issue #7"),
    ],
)
def test_statuses_question_that_fails_is_not_cached(
    root: Path,
    fake: Fake,
    capsys: pytest.CaptureFixture[str],
    answer: tuple[int, str],
    error: str,
) -> None:
    rc, out = answer
    fake.on(f"--hostname {ENTERPRISE} repos/", rc=rc, out=out, err="HTTP 404\n")
    assert pr_flow.main(["status", "7", "backlog"]) == 1
    assert capsys.readouterr().err.startswith(error)
    assert not (root / "common" / "pr-flow-statuses.json").exists()
