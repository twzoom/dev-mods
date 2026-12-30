"""Tests for the start, status and relabel commands of the scripted PR flow."""

import json
import shutil
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

from tests.test_pr_flow import API, HEAD, pr_flow, use_project_config
from tests.test_pr_flow_merge import Fake, pr_json

if TYPE_CHECKING:
    from collections.abc import Callable

VERSION = "snapshot-2026-01-01-0123abcd"
BRANCH = "issue/7-a-thing"
SWAP = "--remove-label merge:auto --add-label merge:manual"


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    items = tmp_path / "data" / "items"
    (items / VERSION).mkdir(parents=True)
    (items / VERSION / "item.csv").write_text("items", encoding="utf-8")
    (items / "VERSION").write_text(f"{VERSION}\n", encoding="utf-8")
    use_project_config(tmp_path)
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture
def fake(root: Path, monkeypatch: pytest.MonkeyPatch) -> Fake:
    stub = Fake(root)
    stub.on("rev-parse HEAD", out=f"{HEAD}\n")
    monkeypatch.setattr(pr_flow.subprocess, "run", stub)
    return stub


@pytest.fixture
def run_cmd(capsys: pytest.CaptureFixture[str]) -> Callable[..., tuple[int, str]]:
    def _run(*argv: str) -> tuple[int, str]:
        code = pr_flow.main(list(argv))
        captured = capsys.readouterr()
        return code, (captured.out if code == 0 else captured.err).strip()

    return _run


SETUP = "uv run --no-project scripts/copy_data.py"


def test_start_creates_worktree_runs_setup_and_syncs(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on(SETUP, out=f"noise\nsample data {VERSION}\n")
    code, message = run_cmd("start", "7", "a-thing")
    assert code == 0
    assert message == (
        f"#7: worktree .claude/worktrees/7 on {BRANCH} at {HEAD[:8]}, "
        f"sample data {VERSION}"
    )
    wt = root / ".claude" / "worktrees" / "7"
    steps = [call for call in fake.calls if "branch --list" not in call]
    assert steps[:4] == [
        f"git -C {root} fetch origin",
        f"git -C {root} worktree add {wt} -b {BRANCH} origin/main",
        f"{SETUP} {root} {wt}",
        f"uv --directory {wt} sync --all-extras",
    ]


def test_start_stacked_branches_from_its_base(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    assert run_cmd("start", "7", "a-thing", "--base", "issue/6-parent")[0] == 0
    assert fake.ran(f"-b {BRANCH} origin/issue/6-parent")


def test_start_runs_setup_in_the_worktree(
    root: Path, monkeypatch: pytest.MonkeyPatch, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    cwds: dict[str, object] = {}

    def fake_run(args: list[str], cwd: object = None, **_: object) -> object:
        cwds[" ".join(args)] = cwd
        out = f"{HEAD}\n" if args[-1] == "HEAD" else ""
        return pr_flow.subprocess.CompletedProcess(args, 0, out, "")

    monkeypatch.setattr(pr_flow.subprocess, "run", fake_run)
    assert run_cmd("start", "7", "a-thing")[0] == 0
    wt = root / ".claude" / "worktrees" / "7"
    assert cwds[f"{SETUP} {root} {wt}"] == wt


def test_start_setup_finds_a_shim(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    shim = str(root / "bin" / "uv.cmd")
    monkeypatch.setenv("PATH", str(root / "bin"))
    monkeypatch.setattr(
        shutil,
        "which",
        lambda path, *_a, **_k: shim if Path(path).name == "uv" else None,
    )
    assert run_cmd("start", "7", "a-thing")[0] == 0
    wt = root / ".claude" / "worktrees" / "7"
    assert f"{shim}{SETUP.removeprefix('uv')} {root} {wt}" in fake.calls


def test_start_refuses_existing_worktree(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    (root / ".claude" / "worktrees" / "7").mkdir(parents=True)
    code, message = run_cmd("start", "7", "a-thing")
    assert code == 1
    assert "already exists" in message
    assert fake.calls == []


def test_start_refuses_existing_branch(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("branch --list issue/7-", out="issue/7-old\n")
    code, message = run_cmd("start", "7", "a-thing")
    assert code == 1
    assert "issue/7-old already exists" in message
    assert not fake.ran("fetch")
    assert not fake.ran("worktree add")


def test_start_setup_failure_removes_the_new_worktree_and_branch(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    """Missing sample data leaves nothing behind, as before the setup was configured."""
    error = "sample data: C:/x/data/items/VERSION does not exist: run scripts/fetch_items.py"
    fake.on(SETUP, rc=1, err=f"uv: noise\n{error}\n")
    code, message = run_cmd("start", "7", "a-thing")
    assert code == 1
    assert message == (
        f"setup failed: {error}; the new worktree and branch were removed"
    )
    wt = root / ".claude" / "worktrees" / "7"
    assert f"git -C {root} worktree remove --force {wt}" in fake.calls
    assert f"git -C {root} branch -D {BRANCH}" in fake.calls
    assert not fake.ran("sync")
    assert not fake.ran("gh api")


def test_start_removes_the_worktree_when_setup_cannot_launch(
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def launch(args: list[str], **options: object) -> object:
        if "scripts/copy_data.py" in args:
            message = "not\nfound"
            raise FileNotFoundError(message)
        return fake(args, **options)

    monkeypatch.setattr(pr_flow.subprocess, "run", launch)
    code, message = run_cmd("start", "7", "a-thing")
    assert code == 1
    assert (
        message
        == "setup failed: uv: not found; the new worktree and branch were removed"
    )
    assert fake.ran("worktree remove --force")
    assert fake.ran("branch -D")


def test_start_reports_a_failed_removal(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on(SETUP, rc=1, err="sample data: missing\n")
    fake.on("worktree remove", rc=1, err="fatal: in use\n")
    code, message = run_cmd("start", "7", "a-thing")
    assert code == 1
    assert message == (
        "setup failed: sample data: missing; "
        "could not remove the new worktree and branch: fatal: in use"
    )


@pytest.mark.parametrize("slug", ["A-thing", "a--thing", "-a", "a_b", "a/b", ""])
def test_start_rejects_bad_slug(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]], slug: str
) -> None:
    code, message = run_cmd("start", "7", "--", slug)
    assert code == 1
    assert message.startswith("slug failed:")
    assert fake.calls == []


def test_start_sync_failure_names_step(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("sync --all-extras", rc=1, err="warning: x\nerror: no solution\n")
    code, message = run_cmd("start", "7", "a-thing")
    assert code == 1
    assert message == "uv sync failed: error: no solution"
    assert not fake.ran("worktree remove")


def write_config(root: Path, text: str) -> None:
    (root / ".claude" / "workflow.toml").write_text(text, encoding="utf-8")


def test_start_without_config_only_syncs_all_extras(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    (root / ".claude" / "workflow.toml").unlink()
    code, message = run_cmd("start", "7", "a-thing")
    assert (code, message) == (
        0,
        f"#7: worktree .agents/worktrees/7 on {BRANCH} at {HEAD[:8]}",
    )
    wt = root / ".agents" / "worktrees" / "7"
    steps = [call for call in fake.calls if "branch --list" not in call]
    assert steps[2] == f"uv --directory {wt} sync --all-extras"


def test_start_copies_configured_files_and_folders(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    write_config(root, '[worktree]\ncopy = ["data/items", ".env.local"]\nsync = []\n')
    (root / ".env.local").write_text("A=1", encoding="utf-8")
    assert run_cmd("start", "7", "a-thing")[0] == 0
    wt = root / ".claude" / "worktrees" / "7"
    assert (wt / "data" / "items" / VERSION / "item.csv").is_file()
    assert (wt / ".env.local").read_text(encoding="utf-8") == "A=1"
    assert f"uv --directory {wt} sync" in fake.calls


def test_start_refuses_missing_copy_before_creating_anything(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    write_config(root, '[worktree]\ncopy = ["data/missing"]\n')
    code, message = run_cmd("start", "7", "a-thing")
    assert code == 1
    assert message == f"copy failed: {root / 'data/missing'} does not exist"
    assert not fake.ran("fetch")


def test_start_copy_failure_removes_the_new_worktree(
    root: Path,
    monkeypatch: pytest.MonkeyPatch,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
) -> None:
    def copytree(*_args: object, **_kwargs: object) -> None:
        message = "disk\nfull"
        raise OSError(message)

    write_config(root, '[worktree]\ncopy = ["data/items"]\n')
    monkeypatch.setattr(pr_flow.shutil, "copytree", copytree)
    code, message = run_cmd("start", "7", "a-thing")
    assert code == 1
    assert message == (
        "copy failed: data/items: disk full; the new worktree and branch were removed"
    )
    assert not fake.ran("sync")


def test_start_fails_on_an_invalid_config(
    root: Path, fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    write_config(root, "[worktree]\nsync = 1\n")
    code, message = run_cmd("start", "7", "a-thing")
    assert (code, message) == (
        1,
        "config failed: .claude/workflow.toml: worktree.sync: must be a list of strings",
    )
    assert fake.calls == []


SET_STATUS = f"{API} --method PATCH -f status="


def set_call(status: str) -> str:
    return f"{SET_STATUS}{status} --silent repos/example/repo/issues/7"


def test_start_sets_in_progress(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    assert run_cmd("start", "7", "a-thing")[0] == 0
    assert fake.calls.count(set_call("In progress")) == 1


@pytest.mark.parametrize(
    ("variable", "key"),
    [
        (
            "CODEX_THREAD_ID",
            "a534e4570ac7b4bdcec57031bb8168a57f752a9715da5dd5e8e854cb221de89a",
        ),
        (
            "CLAUDE_CODE_SESSION_ID",
            "e46fcafe5551b0794b72534ff6d01b2bdf75a57346f1c19d1432f4c07edeb779",
        ),
    ],
)
@pytest.mark.parametrize("status", ["available", "missing", "failed"])
def test_start_signals_session(
    fake: Fake,
    monkeypatch: pytest.MonkeyPatch,
    variable: str,
    key: str,
    status: str,
) -> None:
    """Only a successful start links the session, even without issue statuses."""
    monkeypatch.delenv("CODEX_THREAD_ID", raising=False)
    monkeypatch.delenv("CLAUDE_CODE_SESSION_ID", raising=False)
    monkeypatch.setenv(variable, "one")
    if status == "missing":
        fake.on(f"{API} repos/", out='{"number": 7}')
    if status == "failed":
        fake.on(SET_STATUS, rc=1, err="HTTP 502")
    path = pr_flow.dashboard_events.event_directory() / f"{key}.json"
    assert pr_flow.main(["status", "7", "in-progress"]) == int(status == "failed")
    assert not path.exists()
    fake.on("rev-parse HEAD", rc=1)
    assert pr_flow.main(["start", "7", "a-thing"]) == 1
    assert not path.exists()
    fake.on("rev-parse HEAD", out=HEAD)
    assert pr_flow.main(["start", "7", "a-thing"]) == 0
    assert json.loads(path.read_text(encoding="utf-8")) == {
        "v": 1,
        "repo": "github.com/example/repo",
        "kind": "in-work",
        "number": 7,
    }
    assert pr_flow.main(["start", "8", "another"]) == 0
    assert json.loads(path.read_text(encoding="utf-8"))["number"] == 8


@pytest.mark.parametrize(
    ("claude", "codex"), [("", ""), ("one", "two"), ("bad/id", ""), ("", "x" * 129)]
)
def test_start_without_a_clear_session(
    root: Path, fake: Fake, monkeypatch: pytest.MonkeyPatch, claude: str, codex: str
) -> None:
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", claude)
    monkeypatch.setenv("CODEX_THREAD_ID", codex)
    assert pr_flow.main(["start", "7", "a-thing"]) == 0
    before = list((root / "events").glob("*.json"))
    assert len(before) == 1
    assert pr_flow.main(["status", "7", "in-progress"]) == 0
    assert list((root / "events").glob("*.json")) == before


def test_start_succeeds_when_session_note_cannot_be_written(
    root: Path, fake: Fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("CLAUDE_CODE_SESSION_ID", raising=False)
    monkeypatch.setenv("CODEX_THREAD_ID", "one")
    (root / "events").write_text("blocked", encoding="utf-8")
    assert pr_flow.main(["start", "7", "a-thing"]) == 0
    assert fake.ran(set_call("In progress"))


def test_start_only_warns_when_status_fails(
    fake: Fake, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.on(SET_STATUS, rc=1, err="HTTP 502\n")
    assert pr_flow.main(["start", "7", "a-thing"]) == 0
    captured = capsys.readouterr()
    assert captured.out.startswith("#7: worktree")
    assert captured.err.strip() == (
        "#7: warning: status in-progress not set: set status failed: HTTP 502"
    )


def test_status_sets_the_github_status(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    assert run_cmd("status", "7", "backlog") == (0, "#7: status Backlog")
    assert [c for c in fake.calls if "--method" in c] == [set_call("Backlog")]


def test_status_failure_names_step(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on(SET_STATUS, rc=1, err="HTTP 502\n")
    assert run_cmd("status", "7", "backlog") == (1, "set status failed: HTTP 502")


def test_relabel_issue_and_open_pr(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]]
) -> None:
    fake.on("branch --list issue/7-", out=f"{BRANCH}\n")
    fake.on("gh pr list", out=pr_json("OPEN"))
    code, message = run_cmd("relabel", "7")
    assert code == 0
    assert message == "#7: issue and PR #12 relabeled merge:manual"
    assert f"gh issue edit 7 {SWAP}" in fake.calls
    assert f"gh pr edit 12 {SWAP}" in fake.calls


@pytest.mark.parametrize(
    ("branches", "prs"),
    [("", "[]"), (f"{BRANCH}\n", "[]"), (f"{BRANCH}\n", pr_json("CLOSED"))],
)
def test_relabel_without_pr(
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    branches: str,
    prs: str,
) -> None:
    fake.on("branch --list issue/7-", out=branches)
    fake.on("gh pr list", out=prs)
    code, message = run_cmd("relabel", "7")
    assert code == 0
    assert message == "#7: issue relabeled merge:manual; no open PR"
    assert f"gh issue edit 7 {SWAP}" in fake.calls
    assert not fake.ran("gh pr edit")


@pytest.mark.parametrize("step", ["gh issue edit", "gh pr edit"])
def test_relabel_gh_failure_names_step(
    fake: Fake, run_cmd: Callable[..., tuple[int, str]], step: str
) -> None:
    fake.on("branch --list issue/7-", out=f"{BRANCH}\n")
    fake.on("gh pr list", out=pr_json("OPEN"))
    fake.on(step, rc=1, err="HTTP 502\n")
    code, message = run_cmd("relabel", "7")
    assert code == 1
    assert message == f"{step} failed: HTTP 502"


def test_status_unavailable_is_said_once_and_never_warned(
    fake: Fake, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.on(f"{API} repos/", out='{"number": 7}')
    outputs = []
    for argv in (
        ("start", "7", "a-thing"),
        ("status", "7", "backlog"),
        ("status", "7", "in-progress"),
        ("start", "7", "a-thing"),
    ):
        assert pr_flow.main(list(argv)) == 0
        outputs.append(capsys.readouterr())
    assert [captured.err for captured in outputs] == [""] * 4
    assert outputs[1].out.strip() == (
        "#7: issue statuses are not available on github.com: open/closed only"
    )
    assert outputs[2].out.strip() == "#7: no status set (open/closed only)"
    assert "status" not in outputs[3].out
    assert not fake.ran("--method")
    assert sum(f"{API} repos/" in call for call in fake.calls) == 1


def test_start_only_warns_when_the_status_question_fails(
    fake: Fake, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.on(f"{API} repos/", rc=1, err="HTTP 401\n")
    assert pr_flow.main(["start", "7", "a-thing"]) == 0
    assert capsys.readouterr().err.strip() == (
        "#7: warning: status in-progress not set: set status failed: HTTP 401"
    )


@pytest.mark.parametrize("base", [".agents", ".claude"])
def test_cross_agent_resume(
    root: Path,
    fake: Fake,
    run_cmd: Callable[..., tuple[int, str]],
    monkeypatch: pytest.MonkeyPatch,
    base: str,
) -> None:
    tree = root / base / "worktrees/7"
    tree.mkdir(parents=True)
    (tree / ".git").touch()
    plan = root / ".claude/plans/7.md"
    plan.parent.mkdir()
    plan.touch()
    (root / ".agents").mkdir(exist_ok=True)
    (root / ".claude/workflow.toml").rename(root / ".agents/workflow.toml")
    first = run_cmd("paths", "7")
    monkeypatch.delenv("CLAUDE_PROJECT_DIR")
    fake.on("--git-common-dir", out=str(root / ".git"))
    assert run_cmd("paths", "7") == first
    assert json.loads(first[1])["plan"] == ".claude/plans/7.md"
    assert json.loads(first[1])["worktree"] == f"{base}/worktrees/7"
    assert "already exists" in run_cmd("start", "7", "a-thing")[1]
    assert not fake.ran("worktree add")
