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
NONE = (0, "[]", "")
NO_WORKFLOW = "cat-file -e"
LOCAL = '[test]\nlocal_only = ["-m", "local_only"]\nenv = { NEEDS = "1" }\n'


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
    """Return a stub where shipping a `merge:auto` issue's first push succeeds."""
    stub = Fake(root)
    stub.on("--absolute-git-dir", out=f"{root / 'gitdir'}\n")
    stub.on("branch --list issue/7-", out=f"{BRANCH}\n")
    stub.on("rev-parse issue/", out=f"{HEAD}\n")
    stub.on("rev-parse HEAD", out=f"{HEAD}\n")
    stub.on("gh issue view", out="FEATURE: A thing\nmerge:auto\n")
    stub.on("gh pr create", out=f"{PR_URL}\n")
    # No PR when `ship` and `open` look, then the new one; merged for `cleanup`.
    stub.then(
        "--state all",
        NONE,
        NONE,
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


def write_config(root: Path, text: str) -> None:
    (root / ".claude" / "workflow.toml").write_text(text, encoding="utf-8")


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


@pytest.mark.parametrize("mode", ["auto", "manual"])
def test_ship_returns_without_waiting_for_ci(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]], mode: str
) -> None:
    fake.on("gh issue view", out=f"FEATURE: A thing\nmerge:{mode}\n")
    code, lines = run_cmd(*SHIP)
    assert code == 0
    end = "merges once CI passes" if mode == "auto" else REVIEW
    assert lines[-1].endswith(end)
    assert lines[-1].startswith(PR_URL)
    assert not fake.ran(pr_flow.CI_FIELDS)
    assert not fake.ran("gh pr merge")
    assert fake.ran("status=In review") is (mode == "manual")


def test_ship_clears_a_forgotten_review_phase(
    root: Path, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    events = root / "events"
    assert run_cmd("phase", "7", "code-review")[0] == 0
    assert any("code-review" in path.read_text("utf-8") for path in events.iterdir())
    assert run_cmd(*SHIP)[0] == 0
    assert not any(
        "code-review" in path.read_text("utf-8") for path in events.iterdir()
    )


def test_failed_push_names_its_whole_output(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    error = "! [rejected] non-fast-forward\nerror: failed to push some refs\n"
    fake.on("push -u origin", rc=1, err=error)
    code, lines = run_cmd(*SHIP)
    assert code == 1
    assert lines[-1].startswith("git push failed: error: failed to push some refs;")
    log = root / "gitdir" / pr_flow.SUITE_LOG
    assert "[rejected]" in log.read_text(encoding="utf-8")


def test_ship_runs_only_local_tests(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    write_config(root, LOCAL)
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[0] == f"#7: local tests passed at {HEAD[:8]}"
    suite = fake.calls[call_index(fake, SUITE)]
    assert suite.endswith("-n auto -q -m local_only")
    assert call_index(fake, SUITE) < call_index(fake, "push -u origin")
    record = root / "gitdir" / "pr-flow-local-tests-ok"
    assert record.read_text(encoding="utf-8") == HEAD
    assert not (root / "gitdir" / "pr-flow-full-suite-ok").exists()


def test_ship_does_not_repeat_recorded_local_tests(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    write_config(root, LOCAL)
    (root / "gitdir" / "pr-flow-local-tests-ok").write_text(HEAD, encoding="utf-8")
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[0] == f"#7: local tests already passed at {HEAD[:8]}"
    assert not fake.ran(SUITE)


def test_ship_without_local_tests_runs_none(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[0] == "#7: no local tests configured, CI runs the suite"
    assert not fake.ran(SUITE)


def test_ship_leaves_check_commands_to_ci(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[1] == "#7: not run here, CI must cover: web"
    assert not fake.ran("npm")
    write_config(
        root,
        'no_ci = true\n[[check.commands]]\nname = "web"\ncommand = ["npm", "x"]\n',
    )
    fake.then("--state all", NONE, NONE, (0, pr_json(), ""), (0, pr_json(), ""))
    run_cmd(*SHIP)
    assert fake.ran("npm x")


def test_ship_no_ci_runs_full_suite_and_merges(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    write_config(root, 'no_ci = true\ndefault_merge = "auto"\n')
    code, lines = run_cmd(*SHIP)
    assert code == 0, lines
    assert lines[0] == f"#7: full suite passed at {HEAD[:8]}"
    assert lines[-1].startswith(f"{PR_URL} #7: merged PR #12; #7: cleaned up")
    steps = (SUITE, "push -u origin", "gh pr create", "gh pr merge")
    order = [call_index(fake, step) for step in steps]
    assert order == sorted(order)


def test_ship_no_ci_skips_suite_when_recorded_for_head(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    write_config(root, "no_ci = true\n" + 'default_merge = "auto"\n')
    record_suite(root)
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[0] == f"#7: full suite already passed at {HEAD[:8]}"
    assert not fake.ran(SUITE)
    assert fake.ran("gh pr merge")


@pytest.mark.parametrize(
    ("config", "step"), [(LOCAL, "local tests"), ("no_ci = true\n", "full suite")]
)
def test_ship_failing_local_tests_stop_before_push(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, list[str]]],
    config: str,
    step: str,
) -> None:
    write_config(
        root, config + 'default_merge = "auto"\n' if step == "full suite" else config
    )
    fake.on(SUITE, out="1 failed in 3s\n", rc=1)
    code, lines = run_cmd(*SHIP)
    assert code == 1
    assert len(lines) == 1
    assert lines[0].startswith(f"{step} failed: 1 failed in 3s; whole output in ")
    assert not fake.ran("push -u")
    assert not fake.ran("gh pr create")


@pytest.mark.parametrize("command", [SHIP, ("open", "7", "--body", "body.md")])
def test_auto_push_needs_ui_check(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, list[str]]],
    command: tuple[str, ...],
) -> None:
    fake.on("diff --name-only", out=UI_DIFF)
    code, lines = run_cmd(*command)
    assert code == (3 if command == SHIP else 1)
    assert f"needs the agent UI check at {HEAD[:8]}" in lines[-1]
    assert not fake.ran("push -u")
    assert not fake.ran("gh pr create")
    write_check_record(root, HEAD)
    fake.then("--state all", NONE, NONE, (0, pr_json(), ""))
    if command != SHIP:
        fake.then("--state all", NONE, (0, pr_json(), ""))
    assert run_cmd(*command)[0] == 0
    assert fake.ran("push -u origin")


def test_auto_push_needs_local_tests(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    write_config(root, LOCAL + "")
    code, lines = run_cmd("open", "7", "--body", "body.md")
    assert code == 1
    assert "no local-tests record" in lines[0]
    assert not fake.ran("push -u")
    record_suite(root)
    fake.then("--state all", NONE, (0, pr_json(), ""))
    write_config(root, LOCAL)
    assert run_cmd("open", "7", "--body", "body.md")[0] == 0


@pytest.mark.parametrize("command", [SHIP, ("open", "7", "--body", "body.md")])
def test_auto_push_refuses_manual_label(
    fake: Fake,
    run_cmd: Callable[..., tuple[int, list[str]]],
    command: tuple[str, ...],
) -> None:
    fake.on("--state all", out=pr_json(labels=("merge:manual",)))
    code, lines = run_cmd(*command)
    assert code == 1
    assert "labeled merge:manual: remove that label" in lines[0]
    assert not fake.ran("push -u")
    assert not fake.ran("gh pr edit")


@pytest.mark.parametrize("label", ["merge:auto", "merge:manual"])
def test_push_needs_origin_main(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]], label: str
) -> None:
    fake.on("gh issue view", out=f"FEATURE: A thing\n{label}\n")
    fake.on("merge-base --is-ancestor", rc=1)
    code, lines = run_cmd(*SHIP)
    assert code == 1
    assert "does not contain origin/main" in lines[0]
    assert not fake.ran("push -u")


def test_manual_push_needs_no_ui_check(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    fake.on("gh issue view", out="FEATURE: A thing\nmerge:manual\n")
    fake.on("diff --name-only", out=UI_DIFF)
    assert run_cmd(*SHIP)[0] == 0
    assert fake.ran("push -u origin")


def test_ship_names_a_missing_merge_workflow(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    fake.on(NO_WORKFLOW, rc=1)
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert "won't merge by itself" in lines[-1]
    assert "pr-flow upgrade" in lines[-1]
    assert "pr-flow merge 7" in lines[-1]
    assert fake.ran("cat-file -e origin/main:.github/workflows/merge.yml")


def test_ship_unchanged_head_names_merge(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    fake.on("--state all", out=pr_json())
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert "merges once" not in lines[-1]
    assert "nothing new to push" in lines[-1]
    assert "pr-flow merge 7" in lines[-1]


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


def test_ship_auto_pushes_with_ui_check_record(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    fake.on("diff --name-only", out=UI_DIFF)
    write_check_record(root, HEAD)
    code, _lines = run_cmd(*SHIP)
    assert code == 0
    assert fake.ran("push -u origin")


def test_ship_visible_flag_requires_check(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    code, _lines = run_cmd(*SHIP, "--visible")
    assert code == 3
    assert not fake.ran("push -u")


def test_visible_requirement_persists_without_flag(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    assert run_cmd(*SHIP, "--visible")[0] == 3
    write_check_record(root, HEAD)
    fake.on("rev-parse HEAD", out=f"{NEW_HEAD}\n")
    fake.on("--state all", out="[]")
    code, lines = run_cmd(*SHIP)
    assert code == 3
    assert NEW_HEAD[:8] in lines[-1]
    fake.on("--state all", out=pr_json(head=NEW_HEAD))
    fake.on(pr_flow.CI_FIELDS, out=ci_view(head=NEW_HEAD))
    code, lines = run_cmd("merge", "7")
    assert code == 1
    assert "needs the agent UI check" in lines[0]
    assert not fake.ran("gh pr merge")


def test_merge_visible_flag_writes_marker(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    record_suite(root)
    fake.on("--state all", out=pr_json())
    assert run_cmd("merge", "7", "--visible")[0] == 1
    assert (root / "gitdir" / "pr-flow-ui-check-visible").is_file()
    assert not fake.ran("gh pr merge")


def test_visible_marker_written_when_ship_fails_early(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    fake.on("rev-parse HEAD", rc=1)
    assert run_cmd(*SHIP, "--visible")[0] == 1
    assert (root / "gitdir" / "pr-flow-ui-check-visible").is_file()


def test_ship_waits_for_pr_head(
    fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    old = (0, pr_json(head=NEW_HEAD), "")
    current = (0, pr_json(), "")
    fake.then("--state all", old, old, old, current)
    code, lines = run_cmd(*SHIP)
    assert code == 0
    assert lines[-1].endswith("merges once CI passes")
    assert sum("--state all" in call for call in fake.calls) == 4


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
    assert not fake.ran("push -u")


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


def test_ship_auto_without_visible_pushes_ui_paths(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, list[str]]]
) -> None:
    no_visible(root)
    write_config(root, 'default_merge = "auto"\n')
    fake.on("diff --name-only", out=UI_DIFF)
    code, _lines = run_cmd(*SHIP)
    assert code == 0
    assert fake.ran("push -u origin")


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
    assert not fake.ran("push -u")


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
    assert fake.ran(f"--label merge:{default}")
    assert not fake.ran("gh pr merge")
