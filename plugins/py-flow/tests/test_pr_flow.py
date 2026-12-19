"""Tests for the scripted PR flow (git, gh and uv are stubbed)."""

import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable

SCRIPT = Path(__file__).parents[1] / "scripts" / "pr_flow.py"
_spec = importlib.util.spec_from_file_location("pr_flow", SCRIPT)
assert _spec is not None
assert _spec.loader is not None
pr_flow = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pr_flow)

# A sample project's settings, with every section filled in.
PROJECT_CONFIG = Path(__file__).parent / "fixtures" / "workflow.toml"
HEAD = "abc12345" * 5
PR_URL = "https://github.com/example/repo/pull/7"
ORIGIN = "https://github.com/example/repo.git"
API = "gh api --hostname github.com"
ISSUE = '{"number": 7, "status": null}'  # a repository with issue statuses


def test_dashboard_note(tmp_path: Path) -> None:
    """Notes contain only versioned repository identity and change metadata."""
    events = pr_flow.dashboard_events
    events.notify("github.com/example/repo", 7, "in-work")
    events.notify("github.com/example/repo", 8, "in-work")
    events.pull_request(PR_URL, "pr-opened")
    notes = [
        json.loads(path.read_text(encoding="utf-8"))
        for path in (tmp_path / "events").glob("*.json")
    ]
    assert sorted(notes, key=lambda note: note["number"]) == [
        {"v": 1, "repo": "github.com/example/repo", "number": 7, "kind": "pr-opened"},
        {"v": 1, "repo": "github.com/example/repo", "number": 8, "kind": "in-work"},
    ]


def test_phase_notes(tmp_path: Path) -> None:
    events = pr_flow.dashboard_events
    repo = "github.com/example/repo"
    events.notify(repo, 7, "plan-review")
    events.notify(repo, 8, "mockups")
    events.notify(repo, 7, "code-review")
    notes = [
        json.loads(path.read_text(encoding="utf-8"))
        for path in (tmp_path / "events").glob("*.json")
    ]
    assert sorted(notes, key=lambda note: note["number"]) == [
        {"v": 1, "repo": repo, "number": 7, "kind": "code-review"},
        {"v": 1, "repo": repo, "number": 8, "kind": "mockups"},
    ]
    events.notify(repo, 7, "clear")
    assert len(list((tmp_path / "events").glob("*.json"))) == 1


def ci_view(conclusion: str = "SUCCESS", head: str = HEAD) -> str:
    """Return a current PR snapshot with one run or no registered checks."""
    checks = (
        [
            {
                "__typename": "CheckRun",
                "status": "COMPLETED",
                "conclusion": conclusion,
                "detailsUrl": "https://example.org/run",
            }
        ]
        if conclusion
        else []
    )
    return json.dumps(
        {
            "state": "OPEN",
            "headRefOid": head,
            "statusCheckRollup": checks,
            "labels": [{"name": "merge:auto"}],
            "baseRefName": "main",
            "number": 12,
        }
    )


class Stub:
    """Fake subprocess.run: records calls, answers by command."""

    def __init__(self, root: Path) -> None:
        """Set the defaults the stubbed tools report."""
        self.root = root
        self.dirty = False
        self.labels = "merge:auto"
        self.suite_rc = 0
        self.failing = ""  # a program that fails, as a check command would
        self.existing_pr = ""
        self.issue_out: str | None = None
        self.cwds: list[object] = []
        self.calls: list[list[str]] = []
        self.envs: list[dict[str, str] | None] = []

    def __call__(
        self,
        args: list[str],
        env: dict[str, str] | None = None,
        cwd: object = None,
        **_: object,
    ) -> subprocess.CompletedProcess[str]:
        """Record the call and answer it."""
        self.calls.append(args)
        self.envs.append(env)
        self.cwds.append(cwd)
        if (tool := self.tool_answer(args)) is not None:
            return tool
        out, rc, err = "", 0, ""
        if args[0] == "git" and "status" in args:
            out = " M file.py\n" if self.dirty else ""
        elif (known := self.repository_answer(args)) is not None:
            out = known
        elif args[0] == "git" and args[-1] == "HEAD":
            out = f"{HEAD}\n"
        elif args[0] == "git" and "branch" in args:
            out = "issue/7-thing\n"
        elif args[:3] == ["gh", "issue", "view"]:
            out = self.issue_out
            if out is None:
                out = "FEATURE: A thing\n" + self.labels
        elif args[:3] == ["gh", "pr", "list"]:
            out = self.pr_list()
        elif args[:3] == ["gh", "pr", "create"]:
            out = PR_URL + "\n"
        return subprocess.CompletedProcess(args, rc, out, err)

    def pr_list(self) -> str:
        """List the branch's PR: the existing one, or the one created before."""
        created = any(c[:3] == ["gh", "pr", "create"] for c in self.calls)
        if not self.existing_pr and not created:
            return "[]"
        url = self.existing_pr.strip() or PR_URL
        return json.dumps(
            [{"state": "OPEN", "headRefOid": HEAD, "url": url, "number": 7}]
        )

    def tool_answer(self, args: list[str]) -> subprocess.CompletedProcess[str] | None:
        """Answer the full suite and the check commands."""
        if self.failing and args[0] == self.failing:
            return subprocess.CompletedProcess(
                args, 1, "web/a.ts:1: lint error\n", "npm: noise\n"
            )
        if "pytest" in args:
            rc = self.suite_rc
            out = "1 failed in 3s\n" if rc else ""
            err = "uv: warning: noise\n" if rc else ""
            return subprocess.CompletedProcess(args, rc, out, err)
        return None

    def repository_answer(self, args: list[str]) -> str | None:
        """Answer the questions about the repository and its issue statuses."""
        if pr_flow.CI_FIELDS in args:
            return ci_view()
        if "--absolute-git-dir" in args:
            return f"{self.root / 'gitdir'}\n"
        if "get-url" in args:
            return f"{ORIGIN}\n"
        if "--git-common-dir" in args:
            return f"{self.root / 'common'}\n"
        if args[:2] == ["gh", "api"] and "--method" not in args:
            return ISSUE
        return None


def make_worktree(root: Path, number: int = 7) -> Path:
    """Create an issue's worktree folder as git does: with a `.git` file."""
    wt = root / ".claude" / "worktrees" / str(number)
    wt.mkdir(parents=True, exist_ok=True)
    admin = root / "admin"
    admin.mkdir(exist_ok=True)
    (wt / ".git").write_text(f"gitdir: {admin}\n", encoding="utf-8")
    return wt


def use_project_config(root: Path) -> None:
    """Give a test root the sample project's `.claude/workflow.toml`."""
    target = root / ".claude" / "workflow.toml"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(PROJECT_CONFIG.read_bytes())


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr(pr_flow.time, "sleep", lambda _: None)
    make_worktree(tmp_path)
    (tmp_path / "gitdir").mkdir()
    use_project_config(tmp_path)
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture
def install(monkeypatch: pytest.MonkeyPatch, root: Path) -> Callable[..., Stub]:
    def _install(**options: str | bool | None) -> Stub:
        """Patch subprocess.run with a stub; `options` override its attributes."""
        stub = Stub(root)
        for name, value in options.items():
            assert hasattr(stub, name)
            setattr(stub, name, value)
        monkeypatch.setattr(pr_flow.subprocess, "run", stub)
        return stub

    return _install


def test_test_records_head_on_pass(root: Path, install: Callable[..., Stub]) -> None:
    stub = install()
    assert pr_flow.main(["test", "7"]) == 0
    assert (root / "gitdir" / "pr-flow-full-suite-ok").read_text(
        encoding="utf-8"
    ) == HEAD
    suite = next(i for i, c in enumerate(stub.calls) if "pytest" in c)
    env = stub.envs[suite]
    assert env is not None
    assert env["SAMPLE_REQUIRE_DATA"] == "1"


def test_test_runs_full_suite_in_parallel(
    root: Path, install: Callable[..., Stub]
) -> None:
    stub = install()
    assert pr_flow.main(["test", "7"]) == 0
    suite = next(c for c in stub.calls if "pytest" in c)
    worktree = root / ".claude" / "worktrees" / "7"
    assert suite == [
        *("uv", "run", "--directory", str(worktree), "pytest"),
        *("-m", "slow or not slow", "-n", "auto", "-q"),
    ]


def test_test_no_record_on_fail(
    root: Path, install: Callable[..., Stub], capsys: pytest.CaptureFixture[str]
) -> None:
    record = root / "gitdir" / "pr-flow-full-suite-ok"
    record.write_text("old", encoding="utf-8")
    install(suite_rc=1)
    assert pr_flow.main(["test", "7"]) == 1
    assert not record.exists()
    log = root / "gitdir" / "pr-flow-failed-step.log"
    assert f"1 failed in 3s; whole output in {log}" in capsys.readouterr().err
    assert "1 failed in 3s" in log.read_text(encoding="utf-8")


WEB = ["npm", "--prefix", "web", "run", "check"]


def test_test_runs_the_check_commands(
    root: Path, install: Callable[..., Stub], capsys: pytest.CaptureFixture[str]
) -> None:
    stub = install()
    assert pr_flow.main(["test", "7"]) == 0
    suite = next(i for i, c in enumerate(stub.calls) if "pytest" in c)
    web = stub.calls.index(WEB)
    assert web > suite
    assert stub.cwds[web] == root / ".claude" / "worktrees" / "7"
    assert stub.envs[web] is None  # the normal environment, not `[test] env`
    assert (
        capsys.readouterr().out.strip() == f"#7: full suite, web passed at {HEAD[:8]}"
    )
    assert (root / "gitdir" / "pr-flow-full-suite-ok").is_file()


def test_failing_command_leaves_no_record(
    root: Path, install: Callable[..., Stub], capsys: pytest.CaptureFixture[str]
) -> None:
    install(failing="npm")
    assert pr_flow.main(["test", "7"]) == 1
    assert not (root / "gitdir" / "pr-flow-full-suite-ok").exists()
    assert "web failed: web/a.ts:1: lint error" in capsys.readouterr().err


def test_command_that_cannot_start_names_the_configured_program(
    root: Path,
    install: Callable[..., Stub],
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stub = install()
    found = str(root / "bin" / "npm.cmd")
    monkeypatch.setattr(
        shutil,
        "which",
        lambda path, *_a, **_k: found if Path(path).name == "npm" else None,
    )
    monkeypatch.setenv("PATH", str(root / "bin"))

    def launch(
        args: list[str],
        env: dict[str, str] | None = None,
        cwd: object = None,
        **_: object,
    ) -> object:
        if args[0] == found:
            message = "not\nfound"
            raise FileNotFoundError(message)
        return stub(args, env, cwd)

    monkeypatch.setattr(pr_flow.subprocess, "run", launch)
    assert pr_flow.main(["test", "7"]) == 1
    assert "web failed: npm: not found" in capsys.readouterr().err
    assert not (root / "gitdir" / "pr-flow-full-suite-ok").exists()


def test_test_refuses_dirty_worktree(root: Path, install: Callable[..., Stub]) -> None:
    stub = install(dirty=True)
    assert pr_flow.main(["test", "7"]) == 1
    assert not any("pytest" in c for c in stub.calls)
    assert not (root / "gitdir" / "pr-flow-full-suite-ok").exists()


def test_open_pushes_and_labels(
    root: Path,
    install: Callable[..., Stub],
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    stub = install()
    assert pr_flow.main(["open", "7", "--body", "body.md"]) == 0
    assert capsys.readouterr().out.strip() == PR_URL
    push = next(c for c in stub.calls if "push" in c)
    assert push[-3:] == ["-u", "origin", "issue/7-thing"]
    create = next(c for c in stub.calls if c[:3] == ["gh", "pr", "create"])
    assert create[create.index("--title") + 1] == "#7: FEATURE: A thing"
    assert create[create.index("--base") + 1] == "main"
    assert create[create.index("--body-file") + 1] == str(Path("body.md").resolve())
    assert all(
        cwd == root
        for cwd, c in zip(stub.cwds, stub.calls, strict=True)
        if c[0] == "gh"
    )
    assert create[create.index("--label") + 1] == "merge:auto"
    notes = [
        json.loads(path.read_text(encoding="utf-8"))
        for path in (tmp_path / "events").glob("*.json")
    ]
    assert {note["kind"] for note in notes} == {"pr-opened", "in-work"}


@pytest.mark.parametrize(
    ("label", "status"),
    [("merge:auto", "In progress"), ("merge:manual", "In review")],
)
def test_open_sets_status_by_merge_label(
    install: Callable[..., Stub], label: str, status: str
) -> None:
    stub = install(labels=label)
    assert pr_flow.main(["open", "7", "--body", "body.md"]) == 0
    assert " ".join(stub.calls[-1]) == (
        f"{API} --method PATCH -f status={status} --silent repos/example/repo/issues/7"
    )


@pytest.mark.parametrize(
    ("config", "labels"),
    [
        ("", ""),  # no default: an issue without a label fails
        ("", "merge:auto\nmerge:manual"),
        ('default_merge = "manual"\n', "merge:auto\nmerge:manual"),
    ],
)
def test_open_requires_one_merge_label(
    root: Path, install: Callable[..., Stub], config: str, labels: str
) -> None:
    (root / ".claude" / "workflow.toml").write_text(config, encoding="utf-8")
    stub = install(labels=labels)
    assert pr_flow.main(["open", "7", "--body", "body.md"]) == 1
    assert not any("push" in c for c in stub.calls)


@pytest.mark.parametrize("default", ["auto", "manual"])
def test_open_uses_default_merge_without_a_label(
    root: Path, install: Callable[..., Stub], default: str
) -> None:
    (root / ".claude" / "workflow.toml").write_text(
        f'default_merge = "{default}"\n', encoding="utf-8"
    )
    stub = install(labels="")
    assert pr_flow.main(["open", "7", "--body", "body.md"]) == 0
    create = next(c for c in stub.calls if c[:3] == ["gh", "pr", "create"])
    assert create[create.index("--label") + 1] == f"merge:{default}"
    assert not any(c[:3] == ["gh", "issue", "edit"] for c in stub.calls)


def test_open_stacked_is_manual_against_its_base(install: Callable[..., Stub]) -> None:
    stub = install()
    args = ["open", "7", "--body", "body.md", "--base", "issue/6-parent"]
    assert pr_flow.main(args) == 0
    create = next(c for c in stub.calls if c[:3] == ["gh", "pr", "create"])
    assert create[create.index("--base") + 1] == "issue/6-parent"
    assert create[create.index("--label") + 1] == "merge:manual"


def test_open_refuses_dirty_worktree(install: Callable[..., Stub]) -> None:
    stub = install(dirty=True)
    assert pr_flow.main(["open", "7", "--body", "body.md"]) == 1
    assert not any("push" in c for c in stub.calls)


def test_open_reuses_existing_pr(
    install: Callable[..., Stub], capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    stub = install(existing_pr=PR_URL + "\n")
    assert pr_flow.main(["open", "7", "--body", "body.md"]) == 0
    assert capsys.readouterr().out.strip() == PR_URL
    assert not any(c[:3] == ["gh", "pr", "create"] for c in stub.calls)
    assert ["gh", "pr", "edit", PR_URL, "--add-label", "merge:auto"] in stub.calls
    notes = [
        json.loads(path.read_text(encoding="utf-8"))
        for path in (tmp_path / "events").glob("*.json")
    ]
    assert [note["kind"] for note in notes] == ["in-work"]


def test_status_notification_failure_is_best_effort(
    install: Callable[..., Stub], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub = install()

    def reject_patch(
        args: list[str],
        env: dict[str, str] | None = None,
        cwd: object = None,
        **_kwargs: object,
    ) -> subprocess.CompletedProcess[str]:
        if "PATCH" in args:
            return subprocess.CompletedProcess(args, 1, "", "failed")
        return stub(args, env, cwd)

    monkeypatch.setattr(pr_flow.subprocess, "run", reject_patch)
    assert pr_flow.main(["status", "7", "in-progress"]) == 1
    assert not (tmp_path / "events").exists()
    monkeypatch.setattr(pr_flow.subprocess, "run", stub)
    (tmp_path / "events").write_text("blocked", encoding="utf-8")
    assert pr_flow.main(["status", "7", "in-progress"]) == 0


@pytest.mark.parametrize("existing", ["", PR_URL])
def test_open_labels_before_ci_can_finish(
    install: Callable[..., Stub], existing: str
) -> None:
    stub = install(existing_pr=existing)
    assert pr_flow.main(["open", "7", "--body", "body.md"]) == 0
    push = next(i for i, c in enumerate(stub.calls) if "push" in c)
    if existing:
        edit = ["gh", "pr", "edit", PR_URL, "--add-label", "merge:auto"]
        assert stub.calls.index(edit) < push
    else:
        create = next(c for c in stub.calls if c[:3] == ["gh", "pr", "create"])
        assert "--label" in create
    assert not any(pr_flow.CI_FIELDS in c for c in stub.calls)


def test_issue_leaves_out_comments_of_outsiders(
    install: Callable[..., Stub], capsys: pytest.CaptureFixture[str]
) -> None:
    comments = [
        {"body": "Owner decisions: yes", "authorAssociation": "OWNER"},
        {"body": "Owner decisions: no", "authorAssociation": "NONE"},
    ]
    install(issue_out=json.dumps({"title": "x", "comments": comments}))
    assert pr_flow.main(["issue", "7"]) == 0
    issue = json.loads(capsys.readouterr().out)
    assert issue["comments"] == comments[:1]
    assert issue["hidden_comments"].startswith("1 ")


def test_open_empty_issue_output_is_one_line(
    install: Callable[..., Stub], capsys: pytest.CaptureFixture[str]
) -> None:
    install(issue_out="")
    assert pr_flow.main(["open", "7", "--body", "body.md"]) == 1
    assert (
        capsys.readouterr().err.strip()
        == "gh issue view failed: no title returned for issue #7"
    )


def test_project_root_from_common_dir(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("CLAUDE_PROJECT_DIR", raising=False)
    common = tmp_path / "main" / ".git"
    monkeypatch.setattr(pr_flow, "run", lambda _step, _args, **_: f"{common}\n")
    assert pr_flow.project_root() == common.parent


def test_pr_flow_runs_from_outside_the_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The scripts elsewhere (a plugin cache); the project and its config come from the cwd."""
    monkeypatch.delenv("CLAUDE_PROJECT_DIR", raising=False)
    tools = tmp_path / "plugin"
    tools.mkdir()
    for script in SCRIPT.parent.glob("*.py"):
        shutil.copy2(script, tools / script.name)
    repo = tmp_path / "repo"
    (repo / ".claude").mkdir(parents=True)
    (repo / "sub").mkdir()
    (repo / ".claude" / "workflow.toml").write_text(
        "[worktree]\nsynk = []\n", encoding="utf-8"
    )
    pr_flow.run("git init", ["git", "init", "-q", str(repo)])
    env = {
        key: value for key, value in os.environ.items() if key != "CLAUDE_PROJECT_DIR"
    }
    done = subprocess.run(
        [sys.executable, str(tools / "pr_flow.py"), "start", "7", "a-thing"],
        cwd=repo / "sub",
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert (done.returncode, done.stderr.strip()) == (
        1,
        "config failed: .claude/workflow.toml: worktree.synk: unknown key",
    )
    assert not (repo / ".claude" / "worktrees").exists()


def test_phase_command(
    tmp_path: Path, install: Callable[..., Stub], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The command records and clears a phase, rejects bad input and never fails."""
    install()
    events = tmp_path / "events"
    assert pr_flow.main(["phase", "7", "plan-review"]) == 0
    assert [
        json.loads(path.read_text(encoding="utf-8"))["kind"]
        for path in events.glob("*.json")
    ] == ["plan-review"]
    assert pr_flow.main(["phase", "7", "clear"]) == 0
    assert not list(events.glob("*.json"))
    assert pr_flow.main(["phase", "0", "mockups"]) == 1
    with pytest.raises(SystemExit):
        pr_flow.main(["phase", "7", "approved"])
    blocked = tmp_path / "blocked"
    blocked.write_text("", encoding="utf-8")
    monkeypatch.setattr(pr_flow.dashboard_events, "event_directory", lambda: blocked)
    assert pr_flow.main(["phase", "7", "code-review"]) == 0
