"""Tests for the merge, cleanup and sweep commands of the scripted PR flow."""

import json
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
from typing import TYPE_CHECKING

import pytest

from tests.test_pr_flow import (
    HEAD,
    ISSUE,
    ORIGIN,
    ci_view,
    make_worktree,
    pr_flow,
    use_project_config,
)

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

BRANCH = "issue/7-thing"
OTHER_BRANCH = "issue/8-other"
PR_VIEW = "gh pr view 12 --json state,mergeStateStatus,reviewDecision"


class Fake:
    """Fake subprocess.run: the first route whose text is in the command answers it."""

    def __init__(self, root: Path) -> None:
        """Start with no routes: unmatched commands succeed with no output."""
        self.calls: list[str] = []
        self.routes: list[tuple[str, list[tuple[int, str, str]]]] = []
        self.on(pr_flow.CI_FIELDS, out=ci_view())
        self.on("Get-CimInstance", out="[]")  # the process listing: nothing runs
        self.on("remote get-url origin", out=f"{ORIGIN}\n")
        self.on("--git-common-dir", out=f"{root / 'common'}\n")
        self.on("gh api --hostname github.com repos/", out=ISSUE)

    def on(self, text: str, out: str = "", rc: int = 0, err: str = "") -> None:
        """Answer commands containing `text` (put specific routes first)."""
        self.routes.insert(0, (text, [(rc, out, err)]))

    def then(self, text: str, *answers: tuple[int, str, str]) -> None:
        """Answer commands containing `text` with each answer in turn, the last one repeating."""
        self.routes.insert(0, (text, list(answers)))

    def ran(self, text: str) -> bool:
        """Return whether a command containing `text` ran."""
        return any(text in call for call in self.calls)

    def __call__(
        self, args: list[str], **_: object
    ) -> subprocess.CompletedProcess[str]:
        """Record the command and answer it."""
        call = " ".join(args)
        self.calls.append(call)
        for text, answers in self.routes:
            if text in call:
                rc, out, err = answers.pop(0) if len(answers) > 1 else answers[0]
                return subprocess.CompletedProcess(args, rc, out, err)
        return subprocess.CompletedProcess(args, 0, "", "")


def pr_json(
    state: str = "OPEN",
    labels: tuple[str, ...] = ("merge:auto",),
    base: str = "main",
    head: str = HEAD,
) -> str:
    return json.dumps(
        [
            {
                "number": 12,
                "state": state,
                "headRefOid": head,
                "baseRefName": base,
                "labels": [{"name": name} for name in labels],
                "url": "https://github.com/example/repo/pull/12",
            }
        ]
    )


def view_json(state: str = "OPEN", merge: str = "CLEAN", review: str = "") -> str:
    return json.dumps(
        {"state": state, "mergeStateStatus": merge, "reviewDecision": review}
    )


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    make_worktree(tmp_path)
    (tmp_path / ".claude" / "plans").mkdir()
    (tmp_path / ".claude" / "plans" / "7-1.md").write_text("plan", encoding="utf-8")
    (tmp_path / "gitdir").mkdir()
    (tmp_path / "gitdir" / "pr-flow-full-suite-ok").write_text(HEAD, encoding="utf-8")
    use_project_config(tmp_path)
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
    monkeypatch.setattr(pr_flow.time, "sleep", lambda _seconds: None)
    return tmp_path


@pytest.fixture
def fake(root: Path, monkeypatch: pytest.MonkeyPatch) -> Fake:
    """Return a stub where every step of the happy-path merge succeeds."""
    stub = Fake(root)
    stub.on("--absolute-git-dir", out=f"{root / 'gitdir'}\n")
    stub.on("branch --list issue/7-", out=f"{BRANCH}\n")
    stub.on("branch --list issue/*", out=f"{BRANCH}\n")
    stub.on("rev-parse issue/", out=f"{HEAD}\n")
    stub.on("gh pr list", out=pr_json())
    stub.on(PR_VIEW, out=view_json("MERGED"))
    stub.on("branch --show-current", out="main\n")
    stub.on("closingIssuesReferences", out='{"closingIssuesReferences": []}')
    monkeypatch.setattr(pr_flow.subprocess, "run", stub)
    return stub


@pytest.fixture
def run_cmd(
    fake: Fake, capsys: pytest.CaptureFixture[str]
) -> Callable[..., tuple[int, str]]:
    """Run main and return the exit code and the output (stdout or stderr)."""

    def _run(*argv: str) -> tuple[int, str]:
        code = pr_flow.main(list(argv))
        captured = capsys.readouterr()
        return code, (captured.out if code == 0 else captured.err).strip()

    return _run


def test_merge_refuses_manual_label(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json(labels=("merge:manual",)))
    code, message = run_cmd("merge", "7")
    assert code == 1
    assert "not labeled merge:auto" in message
    assert not fake.ran("gh pr merge")


LOCAL_ONLY = '[test]\nlocal_only = ["-m", "x"]\n'


@pytest.mark.parametrize(
    "case",
    [
        ("", {}, ""),
        ("no_ci = true\n", {}, "run test first"),
        ("no_ci = true\n", {"pr-flow-local-tests-ok": HEAD}, "run test first"),
        ("no_ci = true\n", {"pr-flow-full-suite-ok": HEAD}, ""),
        (LOCAL_ONLY, {}, "run ship first"),
        (LOCAL_ONLY, {"pr-flow-local-tests-ok": "old"}, "run ship first"),
        (LOCAL_ONLY, {"pr-flow-local-tests-ok": HEAD}, ""),
        (LOCAL_ONLY, {"pr-flow-full-suite-ok": HEAD}, ""),
    ],
)
def test_merge_records_by_mode(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    case: tuple[str, dict[str, str], str],
) -> None:
    config, records, refusal = case
    (root / ".claude" / "workflow.toml").write_text(config, encoding="utf-8")
    (root / "gitdir" / "pr-flow-full-suite-ok").unlink()
    for name, head in records.items():
        (root / "gitdir" / name).write_text(head, encoding="utf-8")
    fake.then("gh pr list", (0, pr_json(), ""), (0, pr_json("MERGED"), ""))
    code, message = run_cmd("merge", "7")
    assert code == (1 if refusal else 0), message
    assert refusal in message
    assert fake.ran("gh pr merge") is not bool(refusal)


UI_DIFF = "src/sample_app/ui/app.py\nsrc/sample_app/report/templates/a.html\n"


def write_check_record(root: Path, head: str) -> None:
    record = json.dumps({"head": head, "note": "ok"})
    (root / "gitdir" / "pr-flow-ui-check-ok").write_text(record, encoding="utf-8")


def assert_refused_for_ui_check(fake: Fake, result: tuple[int, str]) -> None:
    code, message = result
    assert code == 1
    assert message == (
        f"merge failed: PR #12 needs the agent UI check at {HEAD[:8]}: "
        "run check/checked, then ship again"
    )
    assert not fake.ran("gh pr checks")
    assert not fake.ran("gh pr merge")


def test_merge_refuses_ui_change_without_check(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("diff --name-only", out=UI_DIFF)
    assert_refused_for_ui_check(fake, run_cmd("merge", "7"))


def test_merge_refuses_stale_check_record(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("diff --name-only", out=UI_DIFF)
    write_check_record(root, "f" * 40)
    assert_refused_for_ui_check(fake, run_cmd("merge", "7"))


def test_merge_refuses_check_record_for_unpushed_head(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    local = "f" * 40
    fake.on("diff --name-only", out=UI_DIFF)
    fake.on("rev-parse HEAD", out=f"{local}\n")
    write_check_record(root, local)
    assert_refused_for_ui_check(fake, run_cmd("merge", "7"))


def test_merge_with_matching_check_record_merges(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("diff --name-only", out=UI_DIFF)
    write_check_record(root, HEAD)
    fake.then("gh pr list", (0, pr_json(), ""), (0, pr_json("MERGED"), ""))
    code, _message = run_cmd("merge", "7")
    assert code == 0
    assert fake.ran("gh pr merge 12 --squash")


def test_merge_without_ui_change_needs_no_record(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("diff --name-only", out="src/sample_app/domain/model.py\n")
    fake.then("gh pr list", (0, pr_json(), ""), (0, pr_json("MERGED"), ""))
    code, _message = run_cmd("merge", "7")
    assert code == 0
    assert fake.ran("gh pr merge 12 --squash")


def test_merge_does_not_wait_for_ci(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr checks", out="lint fail\n", rc=1)
    fake.then("gh pr list", (0, pr_json(), ""), (0, pr_json("MERGED"), ""))
    code, _message = run_cmd("merge", "7")
    assert code == 0
    assert not fake.ran("gh pr checks")
    assert fake.ran("gh pr merge 12 --squash")


def test_merge_refuses_not_main_base(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json(base="issue/6-base"))
    code, message = run_cmd("merge", "7")
    assert code == 1
    assert "not main" in message
    assert not fake.ran("gh pr merge")


def test_merge_refuses_stale_base(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("merge-base --is-ancestor", rc=1)
    code, message = run_cmd("merge", "7")
    assert code == 1
    assert "merge origin/main into the branch" in message
    assert not fake.ran("gh pr merge")


def test_merge_squashes_then_cleans_up(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]], tmp_path: Path
) -> None:
    fake.then("gh pr list", (0, pr_json(), ""), (0, pr_json("MERGED"), ""))
    code, message = run_cmd("merge", "7")
    assert code == 0
    assert message.startswith("#7: merged PR #12; #7: cleaned up")
    order = [
        next(i for i, call in enumerate(fake.calls) if text in call)
        for text in (
            "merge-base --is-ancestor",
            "gh pr merge 12 --squash",
            "worktree remove",
        )
    ]
    assert order == sorted(order)
    assert not list((root / ".claude" / "plans").glob("7-*.md"))
    notes = [
        json.loads(path.read_text(encoding="utf-8"))
        for path in (tmp_path / "events").glob("*.json")
    ]
    assert notes == [
        {"v": 1, "repo": "github.com/example/repo", "number": 12, "kind": "pr-merged"}
    ]


def test_cleanup_deletes_only_this_issues_plans(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    plans = root / ".claude" / "plans"
    for name in ("7.md", "7-review.md", "70.md", "70-review.md"):
        (plans / name).write_text("plan", encoding="utf-8")
    fake.then("gh pr list", (0, pr_json("MERGED"), ""))
    assert run_cmd("cleanup", "7")[0] == 0
    assert sorted(path.name for path in plans.iterdir()) == ["70-review.md", "70.md"]


def test_cleanup_refuses_unmerged(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    code, message = run_cmd("cleanup", "7")
    assert code == 1
    assert "not MERGED" in message
    assert not fake.ran("worktree remove")
    assert not fake.ran("branch -D")


def test_cleanup_skips_unpushed_commits(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on("rev-parse issue/", out="f" * 40 + "\n")
    code, message = run_cmd("cleanup", "7")
    assert code == 1
    assert "not pushed" in message
    assert not fake.ran("branch -D")


def test_cleanup_skips_dirty_worktree(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    wt = root / ".claude" / "worktrees" / "7"
    fake.on(f"-C {wt} status", out=" M file.py\n")
    code, message = run_cmd("cleanup", "7")
    assert code == 1
    assert "dirty" in message
    assert not fake.ran("worktree remove")


def test_cleanup_skips_gone_remote(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on("ls-remote", out="")
    code, _message = run_cmd("cleanup", "7")
    assert code == 0
    assert fake.ran("branch -D " + BRANCH)
    assert not fake.ran("push origin --delete")


def test_cleanup_deletes_existing_remote_branch(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on("ls-remote", out=f"{HEAD}\trefs/heads/{BRANCH}\n")
    code, _message = run_cmd("cleanup", "7")
    assert code == 0
    assert fake.ran(f"push origin --delete {BRANCH}")


def test_cleanup_no_pull_when_dirty(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on(f"-C {root} status", out=" M file.py\n")
    code, message = run_cmd("cleanup", "7")
    assert code == 0
    assert "not updated" in message
    assert not fake.ran("pull --ff-only")


def test_cleanup_pulls_clean_main(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    code, message = run_cmd("cleanup", "7")
    assert code == 0
    assert message == "#7: cleaned up, main updated"
    assert fake.ran("pull --ff-only")


ISSUE_URL = "https://github.com/example/repo/issues/7"
REFS = json.dumps({"closingIssuesReferences": [{"url": ISSUE_URL}]})
CLOSE = f"gh issue close {ISSUE_URL} --reason completed"


@pytest.mark.parametrize("command", [("cleanup", "7"), ("sweep",)])
@pytest.mark.parametrize("state", ["OPEN", "CLOSED"])
def test_cleanup_closes_an_issue_left_open(
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    command: tuple[str, ...],
    state: str,
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on("closingIssuesReferences", out=REFS)
    fake.on("gh issue view", out=json.dumps({"state": state}))
    code, message = run_cmd(*command)
    assert code == 0
    assert fake.ran(CLOSE) is (state == "OPEN")
    said = f"; closed {ISSUE_URL}, still open after PR #12 merged"
    done = "#7: cleaned up, main updated" + (said if state == "OPEN" else "")
    assert message.splitlines()[0] == done


def test_cleanup_says_it_closed_the_issue_when_removal_fails(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on("closingIssuesReferences", out=REFS)
    fake.on("gh issue view", out=json.dumps({"state": "OPEN"}))
    fake.on(f"-C {root / '.claude' / 'worktrees' / '7'} status", out=" M file.py\n")
    code, message = run_cmd("cleanup", "7")
    assert code == 1
    assert "dirty" in message
    assert f"; closed {ISSUE_URL}" in message


@pytest.mark.parametrize("failing", ["closingIssuesReferences", "gh issue close"])
def test_cleanup_goes_on_when_the_issue_cannot_be_closed(
    fake: Fake, capsys: pytest.CaptureFixture[str], failing: str
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on("closingIssuesReferences", out=REFS)
    fake.on("gh issue view", out=json.dumps({"state": "OPEN"}))
    fake.on(failing, rc=1, err="HTTP 502")
    assert pr_flow.main(["cleanup", "7"]) == 0
    captured = capsys.readouterr()
    assert captured.out.strip() == "#7: cleaned up, main updated"
    assert "#7: warning: " in captured.err
    assert "HTTP 502" in captured.err
    assert fake.ran("branch -D " + BRANCH)


def test_cleanup_closes_nothing_for_a_stacked_pr(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED", base="issue/6-base"))
    assert run_cmd("cleanup", "7")[0] == 0
    assert not fake.ran("closingIssuesReferences")
    assert not fake.ran("gh issue close")


def orphan(root: Path) -> Path:
    """Leave the worktree half removed: no `.git` file."""
    wt = root / ".claude" / "worktrees" / "7"
    (wt / ".git").unlink()
    (wt / "left.txt").write_text("left", encoding="utf-8")
    return wt


@pytest.mark.parametrize("command", [("cleanup", "7"), ("sweep",)])
def test_cleanup_recovers_an_orphaned_folder(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    command: tuple[str, ...],
) -> None:
    wt = orphan(root)
    fake.on("gh pr list", out=pr_json("MERGED"))
    code, message = run_cmd(*command)
    assert (code, message) == (0, "#7: cleaned up, main updated")
    assert not wt.exists()
    assert fake.ran("worktree prune")
    assert fake.ran("branch -D " + BRANCH)
    assert not (root / ".claude" / "plans" / "7-1.md").exists()
    assert not fake.ran("worktree remove")
    # Every git command run in the folder names the repository itself.
    assert all("--git-dir=" in call for call in fake.calls if str(wt) in call)


def test_cleanup_keeps_a_changed_leftover(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    wt = orphan(root)
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on("diff-files", out="M\0src/a.py\0D\0src/b.py\0")
    fake.on("--others", out="\0".join(f"new{i}.py" for i in range(6)) + "\0")
    code, message = run_cmd("cleanup", "7")
    assert code == 1
    assert "M src/a.py, ? new0.py" in message
    assert "and 2 more" in message
    assert "src/b.py" not in message
    assert (wt / "left.txt").exists()
    assert not fake.ran("branch -D")


def test_cleanup_orphan_unpushed_commits_kept(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    wt = orphan(root)
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on("rev-parse issue/", out="f" * 40 + "\n")
    code, message = run_cmd("cleanup", "7")
    assert code == 1
    assert "not pushed" in message
    assert (wt / "left.txt").exists()


@pytest.mark.parametrize(
    "case",
    [
        ("stop_processes", True),
        ("stop_processes", False),
        ("probe_free", True),
        ("probe_free", False),
        ("delete_tree", False),
    ],
    ids=lambda case: f"{case[0]}-{'intact' if case[1] else 'orphan'}",
)
def test_cleanup_fails_before_removing_the_branch(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
    case: tuple[str, bool],
) -> None:
    step, intact = case

    def refuse(_wt: Path, *_programs: object) -> None:
        text = f"{step} refused"
        raise pr_flow.removal.RemovalError(text)

    wt = root / ".claude" / "worktrees" / "7" if intact else orphan(root)
    monkeypatch.setattr(pr_flow.removal, step, refuse)
    fake.on("gh pr list", out=pr_json("MERGED"))
    code, message = run_cmd("cleanup", "7")
    assert code == 1
    assert f"remove worktree failed: {step} refused" in message
    assert ("re-run cleanup" in message) == (step == "delete_tree")
    assert wt.is_dir()
    assert not fake.ran("worktree remove")
    assert not fake.ran("branch -D")
    assert (root / ".claude" / "plans" / "7-1.md").exists()


def test_cleanup_stops_and_probes_before_removing_an_intact_worktree(
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    programs: list[object] = []

    def stop(_wt: Path, names: object) -> None:
        programs.append(names)
        fake.calls.append("stop_processes")

    monkeypatch.setattr(pr_flow.removal, "stop_processes", stop)
    monkeypatch.setattr(
        pr_flow.removal, "probe_free", lambda _wt: fake.calls.append("probe_free")
    )
    fake.on("gh pr list", out=pr_json("MERGED"))
    assert run_cmd("cleanup", "7")[0] == 0
    remove = next(i for i, call in enumerate(fake.calls) if "worktree remove" in call)
    assert fake.calls.index("stop_processes") < fake.calls.index("probe_free") < remove
    assert programs == [(("webserver", "run"),)]  # the configured app


def test_app_words_covers_both_apps(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    (root / ".claude" / "workflow.toml").write_text(
        '[visible]\napp = ["a", "run", "{worktree}"]\nreview_app = ["b", "{port}"]\n',
        encoding="utf-8",
    )
    assert pr_flow.app_words(root) == (("a", "run"), ("b",))


def test_cleanup_prunes_when_the_folder_is_gone(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    shutil.rmtree(root / ".claude" / "worktrees" / "7")
    fake.on("gh pr list", out=pr_json("MERGED"))
    assert run_cmd("cleanup", "7")[0] == 0
    prune = next(i for i, call in enumerate(fake.calls) if "worktree prune" in call)
    delete = next(i for i, call in enumerate(fake.calls) if "branch -D" in call)
    assert prune < delete


def test_sweep_recovers_an_interrupted_probe(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    wt = root / ".claude" / "worktrees" / "7"
    wt.rename(wt.with_name("7.removing"))
    fake.on("gh pr list", out=pr_json("MERGED"))
    assert run_cmd("sweep") == (0, "#7: cleaned up, main updated")
    assert fake.ran("worktree remove " + str(wt))


def test_sweep_reports_a_folder_without_a_branch(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    (root / ".claude" / "worktrees" / "9").mkdir()
    fake.on("gh pr list", out=pr_json("OPEN"))
    assert run_cmd("sweep") == (0, "#9: skipped, folder without a branch")


@pytest.mark.parametrize(
    "command",
    [("test", "7"), ("checked", "7", "--note", "x"), ("ship", "7", "--body", "b")],
)
def test_commands_refuse_an_orphan(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    command: tuple[str, ...],
) -> None:
    orphan(root)
    code, message = run_cmd(*command)
    assert code == 1
    assert "not a git worktree" in message
    assert fake.calls == []


def test_sweep_cleans_only_merged(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    (root / ".claude" / "worktrees" / "8").mkdir()
    fake.on("branch --list issue/*", out=f"{BRANCH}\n{OTHER_BRANCH}\n")
    fake.on("branch --list issue/8-", out=f"{OTHER_BRANCH}\n")
    fake.on("--head " + BRANCH, out=pr_json("MERGED"))
    fake.on("--head " + OTHER_BRANCH, out=pr_json("OPEN"))
    code, message = run_cmd("sweep")
    assert code == 0
    assert message.splitlines() == ["#7: cleaned up, main updated"]
    assert not fake.ran("branch -D " + OTHER_BRANCH)


def test_sweep_finds_branch_without_worktree(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    shutil.rmtree(root / ".claude" / "worktrees" / "7")
    fake.on("gh pr list", out=pr_json("MERGED"))
    code, message = run_cmd("sweep")
    assert code == 0
    assert message == "#7: cleaned up, main updated"
    assert not fake.ran("worktree remove")


def test_sweep_nothing_to_clean(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    code, message = run_cmd("sweep")
    assert (code, message) == (0, "nothing to clean")
    assert not fake.ran("branch -D")


MERGED_LIST = "gh pr list --state merged"
MERGED_PRS = json.dumps(
    [
        {
            "number": 12,
            "title": "#7: thing",
            "headRefName": BRANCH,
            "mergedAt": "2026-12-01T10:00:00Z",
        },
        {
            "number": 13,
            "title": "#8: other",
            "headRefName": OTHER_BRANCH,
            "mergedAt": "2026-12-01T11:00:00Z",
        },
    ]
)


def _ci_run(status: str, conclusion: str = "") -> str:
    return json.dumps(
        [
            {
                "status": status,
                "conclusion": conclusion,
                "url": "https://github.com/example/repo/actions/runs/1",
            }
        ]
    )


def test_sweep_reports_ci_of_merged_prs(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on(MERGED_LIST, out=MERGED_PRS)
    fake.on(f"gh run list --branch {BRANCH}", out=_ci_run("completed", "success"))
    fake.on(f"gh run list --branch {OTHER_BRANCH}", out=_ci_run("completed", "failure"))
    code, message = run_cmd("sweep")
    assert code == 0
    assert message.splitlines()[1:] == [
        "PR #12 (#7: thing): CI passed",
        "PR #13 (#8: other): CI failure https://github.com/example/repo/actions/runs/1",
    ]
    assert not fake.ran("--branch main")


def test_sweep_reports_missing_run(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on(MERGED_LIST, out=MERGED_PRS)
    fake.on("gh run list --branch", out="[]")
    _code, message = run_cmd("sweep")
    assert message.splitlines()[1] == "PR #12 (#7: thing): CI run not found"


def test_sweep_advances_the_cutoff_and_uses_it_next_time(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on(MERGED_LIST, out=MERGED_PRS)
    fake.on("gh run list --branch", out=_ci_run("completed", "success"))
    run_cmd("sweep")
    cutoff = (root / ".claude" / "plans" / "sweep-state.txt").read_text("utf-8")
    assert cutoff.endswith("Z")
    assert cutoff > "2026-12-02"
    run_cmd("sweep")
    listings = [call for call in fake.calls if MERGED_LIST in call]
    assert f"merged:>={cutoff}" in listings[-1]


def test_sweep_keeps_unfinished_runs_in_the_window(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on(MERGED_LIST, out=MERGED_PRS)
    fake.on(f"gh run list --branch {BRANCH}", out=_ci_run("completed", "success"))
    fake.on(f"gh run list --branch {OTHER_BRANCH}", out=_ci_run("in_progress"))
    _code, message = run_cmd("sweep")
    assert message.splitlines()[-1] == "PR #13 (#8: other): CI in progress"
    state = root / ".claude" / "plans" / "sweep-state.txt"
    assert state.read_text("utf-8") == "2026-12-01T11:00:00Z"


@pytest.mark.parametrize(("rc", "out"), [(0, "not json"), (0, "[]"), (0, '{"a": 1}')])
def test_sweep_omits_unusable_merged_list(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]], rc: int, out: str
) -> None:
    fake.on(MERGED_LIST, out=out, rc=rc)
    code, message = run_cmd("sweep")
    assert (code, message) == (0, "nothing to clean")


def test_sweep_keeps_the_cutoff_when_gh_fails(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on(MERGED_LIST, rc=1, err="boom")
    _code, message = run_cmd("sweep")
    assert message.splitlines()[-1] == "CI of merged PRs not checked: boom"
    assert not (root / ".claude" / "plans" / "sweep-state.txt").exists()


def test_sweep_keeps_prs_whose_run_cannot_be_read(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on(MERGED_LIST, out=MERGED_PRS)
    fake.on("gh run list --branch", rc=1, err="boom")
    _code, message = run_cmd("sweep")
    assert message.endswith("CI not checked: gh run list failed")
    state = root / ".claude" / "plans" / "sweep-state.txt"
    assert state.read_text("utf-8") == "2026-12-01T10:00:00Z"


def test_sweep_reports_skipped_issue(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on("rev-parse issue/", out="f" * 40 + "\n")
    code, message = run_cmd("sweep")
    assert code == 0
    assert message.startswith("#7: skipped, cleanup failed:")


def test_merge_passes_match_head_commit(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.then("gh pr list", (0, pr_json(), ""), (0, pr_json("MERGED"), ""))
    code, _message = run_cmd("merge", "7")
    assert code == 0
    assert fake.ran(f"gh pr merge 12 --squash --match-head-commit {HEAD}")


def test_merge_reports_cleanup_failure_after_merge(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    """GitHub confirms the merge, but `cleanup` still sees the PR open."""
    code, message = run_cmd("merge", "7")
    assert code == 0
    assert message.startswith("#7: merged PR #12; cleanup skipped: cleanup failed:")
    assert fake.ran("gh pr merge")


def test_merge_base_git_error_is_not_a_stale_base(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("merge-base --is-ancestor", rc=128, err="fatal: bad object")
    code, message = run_cmd("merge", "7")
    assert code == 1
    assert message == "git merge-base failed: fatal: bad object"


def test_other_tools_report_stderr_first(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr merge", out="progress", rc=1, err="boom")
    fake.on(PR_VIEW, out=view_json())
    code, message = run_cmd("merge", "7")
    assert code == 1
    assert message == "gh pr merge failed: boom"


def test_sweep_reports_gh_error(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", rc=1, err="boom")
    code, message = run_cmd("sweep")
    assert code == 0
    assert message.splitlines() == [
        "#7: skipped, gh pr list failed: boom",
        "CI of merged PRs not checked: boom",
        "CI of open PRs not checked: open PRs failed: boom",
    ]


BLOCKED_BY_POLICY = (
    "Pull request example/repo#12 is not mergeable: the base branch policy "
    "prohibits the merge."
)
CONFLICT = (
    "X Pull request is not mergeable: the merge commit cannot be cleanly created.\n"
)
POLICY = (
    "X Pull request example/repo#12 is not mergeable: the base branch policy "
    "prohibits the merge.\nTo use administrator privileges, add the `--admin` flag.\n"
)
PR_LINK = "https://github.com/example/repo/pull/12"


@pytest.mark.parametrize(
    ("output", "view", "reason"),
    [
        (
            POLICY,
            view_json(merge="BLOCKED"),
            BLOCKED_BY_POLICY,
        ),
        (  # wording nobody listed: GitHub's own state says it is blocked
            "! warning: noise\nGraphQL: Waiting on code owner review (mergePullRequest)\n",
            view_json(merge="BLOCKED", review="REVIEW_REQUIRED"),
            "GraphQL: Waiting on code owner review (mergePullRequest)",
        ),
        (  # the state can't be read: the text decides
            "GraphQL: Repository rule violations found\nChanges need a pull request\n",
            "",
            "GraphQL: Repository rule violations found: Changes need a pull request",
        ),
    ],
)
def test_refused_merge_leaves_the_pr_open_with_one_line(
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    output: str,
    view: str,
    reason: str,
) -> None:
    fake.on("gh pr merge", rc=1, err=output)
    fake.on(PR_VIEW, out=view)
    code, message = run_cmd("merge", "7")
    assert (code, message) == (1, f"#7: PR {PR_LINK} open, not merged: {reason}")
    assert sum("gh pr merge" in call for call in fake.calls) == 1
    assert fake.ran("--method PATCH -f status=In review")
    assert not fake.ran("worktree remove")
    assert not fake.ran("branch -D")


@pytest.mark.parametrize(
    ("output", "view"),
    [
        ("error connecting to api.github.com\n", ""),
        (CONFLICT, view_json(merge="DIRTY", review="REVIEW_REQUIRED")),
    ],
)
def test_failed_merge_that_is_no_refusal_keeps_the_status(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]], output: str, view: str
) -> None:
    fake.on("gh pr merge", rc=1, err=output)
    fake.on(PR_VIEW, out=view)
    code, message = run_cmd("merge", "7")
    assert code == 1
    assert message.startswith("gh pr merge failed: ")
    assert "\n" not in message
    assert not fake.ran("--method PATCH")
    assert not fake.ran("branch -D")


def test_refused_merge_when_gh_only_queues_it(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]], tmp_path: Path
) -> None:
    fake.on(PR_VIEW, out=view_json())
    code, message = run_cmd("merge", "7")
    assert code == 1
    assert message == (
        f"#7: PR {PR_LINK} open, not merged: queued or set to merge automatically"
    )
    assert fake.ran("--method PATCH -f status=In review")
    assert not fake.ran("branch -D")
    notes = [
        json.loads(path.read_text(encoding="utf-8"))
        for path in (tmp_path / "events").glob("*.json")
    ]
    assert all(note["kind"] != "pr-merged" for note in notes)


def test_merge_trusts_the_pr_state_over_a_failing_gh(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    """`gh` fails after GitHub merged: the PR's state decides."""
    fake.on("gh pr merge", rc=1, err="error connecting to api.github.com\n")
    fake.then("gh pr list", (0, pr_json(), ""), (0, pr_json("MERGED"), ""))
    code, message = run_cmd("merge", "7")
    assert code == 0, message
    assert message.startswith("#7: merged PR #12; ")
    assert fake.ran("branch -D")
    assert not fake.ran("--method PATCH")


@pytest.mark.parametrize("merged", [True, False])
def test_merge_with_an_unreadable_state_leaves_it_to_cleanup(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]], merged: object
) -> None:
    fake.on(PR_VIEW, rc=1, err="HTTP 502\n")
    after = pr_json("MERGED" if merged else "OPEN")
    fake.then("gh pr list", (0, pr_json(), ""), (0, after, ""))
    code, message = run_cmd("merge", "7")
    assert fake.ran("branch -D") is merged
    if merged:
        assert code == 0, message
    else:
        assert code == 1
        assert message.startswith(f"#7: PR {PR_LINK} merge state unknown: cleanup")


def test_direct_merge_requires_ci(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on(pr_flow.CI_FIELDS, out=ci_view("CANCELLED"))
    code, message = run_cmd("merge", "7")
    assert code == 1
    assert "CANCELLED" in message
    assert not fake.ran("gh pr merge")


def test_sweep_open_failures(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    pr = json.loads(ci_view("FAILURE"))
    fake.on(
        "--state open",
        out=json.dumps([dict(pr, number=17, url="https://example.org/pr")]),
    )
    code, message = run_cmd("sweep")
    assert code == 0
    assert "PR #17 https://example.org/pr CI FAILURE https://example.org/run" in message


@pytest.mark.parametrize(
    ("changes", "advice"),
    [
        ({"headRefName": "issue/9-x"}, "run pr-flow merge 9"),
        ({"headRefName": "other"}, "run pr-flow merge <issue>"),
        ({"labels": [{"name": "merge:auto"}, {"name": "merge:manual"}]}, ""),
        ({"labels": [{"name": "merge:manual"}]}, ""),
        ({"statusCheckRollup": []}, ""),
    ],
)
def test_sweep_reports_green_unmerged_auto_pr(
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    changes: dict[str, object],
    advice: str,
) -> None:
    pr = json.loads(ci_view()) | {
        "number": 17,
        "url": "https://example.org/pr",
        "headRefName": "issue/9-x",
    }
    fake.on("--state open", out=json.dumps([pr | changes]))
    code, message = run_cmd("sweep")
    assert code == 0
    assert ("CI passed, not merged" in message) is bool(advice)
    assert advice in message


@pytest.mark.parametrize(
    "answer",
    [
        (0, ci_view(head="f" * 40), ""),
        (1, "", "unavailable"),
        (0, "{}", ""),
        (0, ci_view("UNKNOWN"), ""),
    ],
)
def test_unverified_ci(
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    answer: tuple[int, str, str],
) -> None:
    fake.then(pr_flow.CI_FIELDS, (0, ci_view(), ""), answer)
    assert run_cmd("merge", "7")[0] == 1
    assert not fake.ran("gh pr merge")


def test_merge_no_checks_needs_no_ci(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake.on(pr_flow.CI_FIELDS, out=ci_view(""))
    monkeypatch.setattr(pr_flow, "CI_WAIT", 0)
    code, message = run_cmd("merge", "7")
    assert code == 1
    assert "no checks registered" in message
    (root / ".claude" / "workflow.toml").write_text("no_ci = true", encoding="utf-8")
    fake.then("gh pr list", (0, pr_json(), ""), (0, pr_json("MERGED"), ""))
    assert run_cmd("merge", "7")[0] == 0


@pytest.mark.parametrize(
    "change", [{"labels": [{"name": "merge:manual"}]}, {"baseRefName": "other"}]
)
def test_permission_changes_during_ci(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]], change: dict[str, object]
) -> None:
    updated = json.loads(ci_view()) | change
    fake.then(pr_flow.CI_FIELDS, (0, ci_view(), ""), (0, json.dumps(updated), ""))
    assert run_cmd("merge", "7")[0] == 1
    assert not fake.ran("gh pr merge")


@pytest.mark.parametrize("item", ["plans/7-1.md", "worktrees/7"])
def test_cleanup_conflict(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]], item: str
) -> None:
    duplicate = root / ".agents" / item
    duplicate.parent.mkdir(parents=True)
    duplicate.touch()
    code, message = run_cmd("cleanup", "7")
    assert code == 1
    assert "duplicate workflow state" in message
    assert not fake.calls
    assert (root / ".claude" / item).exists()


def test_shared_discovery(root: Path, fake: Fake) -> None:
    (root / ".agents/worktrees/8").mkdir(parents=True)
    assert pr_flow.issue_numbers(root) == [7, 8]


def test_pane_cleanup_once(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("--git-common-dir", out=str(root / ".git"))
    (root / ".git").mkdir(exist_ok=True)
    fake.on("branch --show-current", out=BRANCH)
    fake.on("rev-parse HEAD", out=HEAD)
    pr = json.loads(pr_json("MERGED"))[0]
    pr.update(headRefName=BRANCH, isCrossRepository=False)
    fake.on("gh pr list", out=json.dumps([pr]))
    fake.on("ls-remote", out=f"newer\trefs/heads/{BRANCH}")
    args = ("cleanup", "7", "--merged", pr["url"], HEAD)
    first = run_cmd(*args)
    assert "remote head changed" in first[1]
    assert run_cmd(*args) == first
    assert not fake.ran("update-ref")
    assert sum("ls-remote" in call for call in fake.calls) == 1
    assert not fake.ran("branch -D")


def test_cleanup_racing_push(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on("ls-remote", out=f"{HEAD}\trefs/heads/{BRANCH}")
    fake.on("--force-with-lease", rc=1, err="stale info")
    assert run_cmd("cleanup", "7")[0] != 0
    assert fake.ran(f"--force-with-lease=refs/heads/{BRANCH}:{HEAD}")


@pytest.mark.parametrize(
    ("detail", "reason"),
    [
        ("worktree private is dirty", "dirty worktree"),
        ("folder is in use by private", "folder in use"),
        ("private commits were not pushed", "unpushed commits"),
        ("private", "manually"),
    ],
)
def test_pane_reason(detail: str, reason: str) -> None:
    text = pr_flow.pane_reason(pr_flow.FlowError(detail))
    assert reason in text
    assert "private" not in text


def test_cleanup_local_race(root: Path, fake: Fake) -> None:
    fake.on("branch --show-current", out=BRANCH)
    fake.on("rev-parse HEAD", out=HEAD)
    pr = json.loads(pr_json("MERGED"))[0]
    pr.update(headRefName=BRANCH, isCrossRepository=False)
    fake.on("gh pr list", out=json.dumps([pr]))
    # A commit lands while the worktree is being removed.
    fake.on("ls-remote", out=f"{HEAD}\trefs/heads/{BRANCH}")
    fake.then("rev-parse issue/", (0, HEAD, ""), (0, "f" * 40, ""))
    with pytest.raises(pr_flow.FlowError, match="local head changed"):
        pr_flow.clean_branch(root, 7, [pr["url"], HEAD])
    assert not fake.ran("update-ref")
    assert not fake.ran("push origin")


def test_cleanup_can_be_tried_again_after_a_refused_push(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    fake.on("ls-remote", out=f"{HEAD}\trefs/heads/{BRANCH}")
    fake.then("push origin --delete", (1, "", "protected branch"), (0, "", ""))
    code, message = run_cmd("cleanup", "7")
    assert code == 1
    assert "protected branch" in message
    assert not fake.ran("branch -D")
    assert (root / ".claude" / "plans" / "7-1.md").exists()
    assert run_cmd("sweep")[1].startswith("#7: cleaned up")
    assert fake.ran("branch -D " + BRANCH)


def test_cleanup_goes_on_when_github_deleted_the_branch_first(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("gh pr list", out=pr_json("MERGED"))
    there = (0, f"{HEAD}\trefs/heads/{BRANCH}", "")
    fake.then("ls-remote", there, there, (0, "", ""))
    fake.on("push origin --delete", rc=1, err="remote ref does not exist")
    assert run_cmd("cleanup", "7") == (0, "#7: cleaned up, main updated")


def test_sweep_goes_on_after_a_plan_that_is_open(
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def refuse(*_args: object, **_kwargs: object) -> None:
        raise PermissionError(13, "in use by another process")

    fake.on("gh pr list", out=pr_json("MERGED"))
    monkeypatch.setattr(pr_flow.Path, "unlink", refuse)
    code, message = run_cmd("sweep")
    assert code == 0
    assert "#7: skipped, delete plan failed" in message
    assert not fake.ran("branch -D")


def test_concurrent_cleanup(root: Path, fake: Fake) -> None:
    fake.on("--git-common-dir", out=str(root / ".git"))
    (root / ".git").mkdir(exist_ok=True)
    fake.on("branch --show-current", out=BRANCH)
    fake.on("rev-parse HEAD", out=HEAD)
    pr = json.loads(pr_json("MERGED"))[0]
    pr.update(headRefName=BRANCH, isCrossRepository=False)
    fake.on("gh pr list", out=json.dumps([pr]))
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [
            pool.submit(pr_flow.cmd_cleanup, root, 7, [pr["url"], HEAD])
            for _ in range(2)
        ]
    assert any("cleaned up" in result.result() for result in results)
    assert sum("update-ref" in call for call in fake.calls) == 1


def test_detached_cleanup(root: Path, fake: Fake) -> None:
    pr = json.loads(pr_json("MERGED"))[0]
    pr.update(headRefName=BRANCH, isCrossRepository=False)
    fake.on("gh pr list", out=json.dumps([pr]))
    fake.on("branch --show-current", out="")
    fake.on("rev-parse HEAD", out="new")
    with pytest.raises(pr_flow.FlowError, match="detached"):
        pr_flow.clean_branch(root, 7, [pr["url"], HEAD])
    assert not fake.ran("worktree remove")


def test_interrupted_cleanup(root: Path, fake: Fake) -> None:
    fake.on("--git-common-dir", out=str(root / ".git"))
    common = root / ".git"
    common.mkdir(exist_ok=True)
    url = "https://github.com/example/repo/pull/12"
    pr_flow.cmd_cleanup(root, 7, [url, HEAD])
    (claim,) = common.glob("pr-flow-cleanup-*")
    claim.write_bytes(b"")
    assert "interrupted" in pr_flow.cmd_cleanup(root, 7, [url, HEAD])
    assert sum("gh pr list" in call for call in fake.calls) == 1
