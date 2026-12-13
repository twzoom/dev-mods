"""Tests for the ship command and the UI check gate of the scripted PR flow."""

import itertools
from typing import TYPE_CHECKING

import pytest

from tests.test_pr_flow import (
    HEAD,
    PR_URL,
    ci_view,
    make_worktree,
    pr_flow,
    use_project_config,
)
from tests.test_pr_flow_merge import (
    BRANCH,
    PR_VIEW,
    Fake,
    pr_json,
    view_json,
    write_check_record,
)

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

NEW_HEAD = "f" * 40
SHIP = ("ship", "7", "--body", "body.md")
REVIEW = "#7: review app at http://localhost:1234"
UI_DIFF = "src/sample_app/ui/app.py\n"
# Not the bare tool name: pytest's own tmp folder, part of the git calls, contains it.
SUITE = "pytest -m"


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    make_worktree(tmp_path)
    (tmp_path / "gitdir").mkdir()
    use_project_config(tmp_path)
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
    monkeypatch.setattr(pr_flow.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(pr_flow, "cmd_review", lambda _root, _number: REVIEW)
    return tmp_path


@pytest.fixture
def fake(root: Path, monkeypatch: pytest.MonkeyPatch) -> Fake:
    """Return a stub where every step of shipping a `merge:auto` issue succeeds."""
    stub = Fake(root)
    stub.on("--absolute-git-dir", out=f"{root / 'gitdir'}\n")
    stub.on("branch --list issue/7-", out=f"{BRANCH}\n")
    stub.on("rev-parse issue/", out=f"{HEAD}\n")
    stub.on("rev-parse HEAD", out=f"{HEAD}\n")
    stub.on("gh issue view", out="FEATURE: A thing\nmerge:auto\n")
    stub.on("gh pr create", out=f"{PR_URL}\n")
    stub.then(
        "--state all",
        (0, pr_json(), ""),
        (0, pr_json(), ""),
        (0, pr_json("MERGED"), ""),
    )
    stub.on(PR_VIEW, out=view_json("MERGED"))
    stub.on("branch --show-current", out="main\n")
    monkeypatch.setattr(pr_flow.subprocess, "run", stub)
    return stub


@pytest.fixture
def run_cmd(
    fake: Fake, capsys: pytest.CaptureFixture[str]
) -> Callable[..., tuple[int, list[str]]]:
    """Run main and return the exit code and the output lines (stderr on a failure)."""

    def _run(*argv: str) -> tuple[int, list[str]]:
        code = pr_flow.main(list(argv))
        captured = capsys.readouterr()
        return code, (captured.err if code == 1 else captured.out).splitlines()

    return _run


def record_suite(root: Path, head: str = HEAD) -> None:
    (root / "gitdir" / "pr-flow-full-suite-ok").write_text(head, encoding="utf-8")


def call_index(fake: Fake, text: str) -> int:
    return next(i for i, call in enumerate(fake.calls) if text in call)


@pytest.mark.parametrize(
    "path",
    [
        "src/sample_app/ui/app.py",
        "src/sample_app/report/templates/a.html",
        ".webserver/config.toml",
        "src/sample_app/domain/theme.py",
        "src/sample_app/domain/assets/logo.svg",
    ],
)
def test_check_needed_for_ui_paths(root: Path, fake: Fake, path: str) -> None:
    fake.on("diff --name-only", out=f"docs/x.md\n{path}\n")
    wt = root / ".claude" / "worktrees" / "7"
    assert pr_flow.ui_check_needed(root, wt, HEAD, visible=False)


def test_check_not_needed_elsewhere(root: Path, fake: Fake) -> None:
    fake.on(
        "diff --name-only",
        out="src/sample_app/domain/model.py\ndocs/x.md\n",
    )
    wt = root / ".claude" / "worktrees" / "7"
    assert not pr_flow.ui_check_needed(root, wt, HEAD, visible=False)


def test_check_needed_with_visible_flag(root: Path, fake: Fake) -> None:
    fake.on("diff --name-only", out="docs/x.md\n")
    wt = root / ".claude" / "worktrees" / "7"
    assert pr_flow.ui_check_needed(root, wt, HEAD, visible=True)


def test_diff_uses_no_renames_and_pr_head(root: Path, fake: Fake) -> None:
    wt = root / ".claude" / "worktrees" / "7"
    pr_flow.ui_check_needed(root, wt, NEW_HEAD, visible=False)
    diff = fake.calls[call_index(fake, "diff --name-only")]
    assert "--no-renames" in diff
    assert diff.endswith(f"origin/main...{NEW_HEAD}")


def test_ship_auto_runs_suite_opens_and_merges(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[0] == f"#7: full suite, web passed at {HEAD[:8]}"
    assert lines[1].startswith(f"{PR_URL} #7: merged PR #12; #7: cleaned up")
    steps = (SUITE, "push -u origin", "gh pr create", "gh pr merge")
    order = [call_index(fake, step) for step in steps]
    assert order == sorted(order)


def test_ship_skips_suite_when_recorded_for_head(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    record_suite(root)
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[0] == f"#7: full suite already passed at {HEAD[:8]}"
    assert not fake.ran(SUITE)
    assert fake.ran("gh pr merge")


def test_ship_failing_suite_stops_before_push(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    fake.on(SUITE, out="1 failed in 3s\n", rc=1)
    code, lines = run_cmd(*SHIP)
    assert code == 1
    assert len(lines) == 1
    assert lines[0].startswith("full suite failed: 1 failed in 3s; whole output in ")
    assert not fake.ran("push")
    assert not fake.ran("gh pr")


def test_ship_manual_opens_and_starts_review_app(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    fake.on("gh issue view", out="FEATURE: A thing\nmerge:manual\n")
    fake.on("diff --name-only", out=UI_DIFF)
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[-1] == f"{PR_URL} {REVIEW}"
    assert fake.ran("gh pr create")
    assert not fake.ran("gh pr merge")


@pytest.mark.parametrize(
    "config",
    [
        '[visible]\nreview_app = ["serve"]\n',
        '[visible]\napp = ["a"]\nreview_app = ["serve"]\n',
    ],
)
def test_ship_manual_starts_the_review_app_when_review_app_is_set(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, list[str]]],
    monkeypatch: pytest.MonkeyPatch,
    config: str,
) -> None:
    (root / ".claude" / "workflow.toml").write_text(config, encoding="utf-8")
    monkeypatch.setattr(pr_flow, "cmd_review", lambda *_a: REVIEW)
    fake.on("gh issue view", out="FEATURE: A thing\nmerge:manual\n")
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[-1] == f"{PR_URL} {REVIEW}"


def test_ship_auto_stops_after_open_without_ui_check(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    fake.on("diff --name-only", out=UI_DIFF)
    code, lines = run_cmd(*SHIP)
    assert code == 3
    assert lines[-1] == (
        f"#7: PR {PR_URL} open, not merged: needs the agent UI check at "
        f"{HEAD[:8]} (pr-flow check/checked, then ship again)"
    )
    assert fake.ran("gh pr create")
    assert not fake.ran("gh pr merge")


def test_ship_auto_merges_with_ui_check_record(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    fake.on("diff --name-only", out=UI_DIFF)
    write_check_record(root, HEAD)
    code, _lines = run_cmd(*SHIP)
    assert code == 0
    assert fake.ran("gh pr merge 12 --squash")


def test_ship_visible_flag_requires_check(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    code, _lines = run_cmd(*SHIP, "--visible")
    assert code == 3
    assert not fake.ran("gh pr merge")


def test_visible_requirement_persists_without_flag(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    assert run_cmd(*SHIP, "--visible")[0] == 3
    write_check_record(root, HEAD)
    fake.on("rev-parse HEAD", out=f"{NEW_HEAD}\n")
    fake.on(pr_flow.CI_FIELDS, out=ci_view(head=NEW_HEAD))
    fake.on("--state all", out=pr_json(head=NEW_HEAD))
    code, lines = run_cmd(*SHIP)
    assert code == 3
    assert NEW_HEAD[:8] in lines[-1]
    code, lines = run_cmd("merge", "7")
    assert code == 1
    assert "needs the agent UI check" in lines[0]
    assert not fake.ran("gh pr merge")


def test_merge_visible_flag_writes_marker(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    record_suite(root)
    assert run_cmd("merge", "7", "--visible")[0] == 1
    assert (root / "gitdir" / "pr-flow-ui-check-visible").is_file()
    assert not fake.ran("gh pr merge")


def test_visible_marker_written_when_ship_fails_early(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    fake.on(SUITE, rc=1)
    assert run_cmd(*SHIP, "--visible")[0] == 1
    assert (root / "gitdir" / "pr-flow-ui-check-visible").is_file()


def test_ship_waits_for_pr_head(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    old = (0, pr_json(head=NEW_HEAD), "")
    current = (0, pr_json(), "")
    fake.then("--state all", old, current, current, (0, pr_json("MERGED"), ""))
    code, _lines = run_cmd(*SHIP)
    assert code == 0
    assert fake.ran(f"--match-head-commit {HEAD}")


def test_ship_fails_when_pr_head_never_updates(
    fake: Fake,
    run_cmd: Callable[..., tuple[int, list[str]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ticks = itertools.count(0, 10)
    monkeypatch.setattr(pr_flow.time, "monotonic", lambda: float(next(ticks)))
    fake.on("--state all", out=pr_json(head=NEW_HEAD))
    code, lines = run_cmd(*SHIP)
    assert code == 1
    assert lines[0].startswith("PR head failed: PR at ffffffff")
    assert not fake.ran("gh pr merge")


def test_ship_refuses_dirty_worktree(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    fake.on("status --porcelain", out=" M file.py\n")
    code, lines = run_cmd(*SHIP)
    assert code == 1
    assert "dirty" in lines[0]
    assert not fake.ran(SUITE)
    assert not fake.ran("push")


def no_visible(root: Path) -> None:
    """Configure a project without `[visible]`: no UI check, no review app."""
    (root / ".claude" / "workflow.toml").write_text("[test]\n", encoding="utf-8")


def test_no_visible_section_never_needs_the_check(root: Path, fake: Fake) -> None:
    no_visible(root)
    fake.on("diff --name-only", out=UI_DIFF)
    wt = root / ".claude" / "worktrees" / "7"
    (root / "gitdir" / "pr-flow-ui-check-visible").write_text("", encoding="utf-8")
    assert not pr_flow.ui_check_needed(root, wt, HEAD, visible=True)
    assert not fake.ran("diff")


def test_ship_auto_without_visible_merges_ui_paths(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    no_visible(root)
    fake.on("diff --name-only", out=UI_DIFF)
    code, _lines = run_cmd(*SHIP)
    assert code == 0
    assert fake.ran("gh pr merge")


def test_ship_manual_without_visible_starts_no_app(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, list[str]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    no_visible(root)
    monkeypatch.setattr(pr_flow, "cmd_review", pytest.fail)
    fake.on("gh issue view", out="FEATURE: A thing\nmerge:manual\n")
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[-1] == f"{PR_URL} #7: no review app configured"


def test_ship_manual_with_visible_but_no_app_starts_none(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, list[str]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    (root / ".claude" / "workflow.toml").write_text("[visible]\n", encoding="utf-8")
    monkeypatch.setattr(pr_flow, "cmd_review", pytest.fail)
    fake.on("gh issue view", out="FEATURE: A thing\nmerge:manual\n")
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[-1] == f"{PR_URL} #7: no review app configured"


@pytest.mark.parametrize("command", [SHIP, ("merge", "7")])
def test_visible_flag_without_visible_section_fails(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, list[str]]],
    command: tuple[str, ...],
) -> None:
    no_visible(root)
    code, lines = run_cmd(*command, "--visible")
    assert code == 1
    assert lines == [
        "config failed: --visible needs a [visible] section in .claude/workflow.toml"
    ]
    assert not (root / "gitdir" / "pr-flow-ui-check-visible").exists()
    assert not fake.ran("push")


@pytest.mark.parametrize("default", ["auto", "manual"])
def test_ship_default_merge_decides_for_an_unlabeled_issue(
    root: Path,
    fake: Fake,
    capsys: pytest.CaptureFixture[str],
    default: str,
) -> None:
    (root / ".claude" / "workflow.toml").write_text(
        f'default_merge = "{default}"\n', encoding="utf-8"
    )
    fake.on("gh issue view", out="FEATURE: A thing\n")
    assert pr_flow.main(list(SHIP)) == 0, capsys.readouterr().err
    assert fake.ran(f"--add-label merge:{default}")
    assert fake.ran("gh pr merge") is (default == "auto")


@pytest.mark.parametrize("mode", ["manual", "auto"])
def test_ci_fix(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]], mode: str
) -> None:
    fake.on("gh issue view", out=f"FEATURE: A thing\nmerge:{mode}\n")
    fake.on("--state open", out=PR_URL)
    fake.on(pr_flow.CI_FIELDS, out=ci_view("FAILURE"))
    assert run_cmd(*SHIP)[0] == 1
    assert not fake.ran("gh pr merge")
    assert not fake.ran("status=In review")
    if mode == "manual":
        assert fake.ran("status=In progress")
    fake.on("rev-parse HEAD", out=NEW_HEAD)
    fake.on("--state all", out=pr_json(head=NEW_HEAD))
    green = (0, ci_view(head=NEW_HEAD), "")
    fake.then(pr_flow.CI_FIELDS, (0, ci_view("", NEW_HEAD), ""), green, green)
    assert run_cmd(*SHIP)[0] == 0
    assert fake.ran("gh pr merge") == (mode == "auto")


@pytest.mark.parametrize(
    "answer",
    [
        (0, ci_view(head=NEW_HEAD), ""),
        (1, "", "unavailable"),
        (0, "{}", ""),
        (0, ci_view("UNKNOWN"), ""),
    ],
)
def test_unverified_ci(
    fake: Fake,
    run_cmd: Callable[..., tuple[int, list[str]]],
    answer: tuple[int, str, str],
) -> None:
    fake.then(pr_flow.CI_FIELDS, (0, ci_view(), ""), answer)
    assert run_cmd(*SHIP)[0] == 1
    assert not fake.ran("gh pr merge")


def test_no_ci_requires_opt_out(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, list[str]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake.on("gh issue view", out="FEATURE: A thing\nmerge:manual\n")
    fake.on(pr_flow.CI_FIELDS, out=ci_view(""))
    monkeypatch.setattr(pr_flow, "CI_WAIT", 0)
    code, lines = run_cmd(*SHIP)
    assert code == 1
    assert "no checks registered" in lines[0]
    (root / ".claude" / "workflow.toml").write_text("no_ci = true", encoding="utf-8")
    assert run_cmd(*SHIP)[0] == 0
