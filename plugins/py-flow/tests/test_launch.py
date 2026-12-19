"""Test the complete preview, confirmation, dispatch and session gate without a live write."""

import json
import subprocess
from pathlib import Path
from typing import IO, Any, cast

import pytest

from tests.test_pr_flow import pr_flow

launch = pr_flow.launch
im = pr_flow.issue_models
remote = pr_flow.github_repo.Remote("github.com", "example", "orchard")
error = pr_flow.models.ModelError


@pytest.fixture
def preview(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    issue = im.Issue(7, ["model:balanced+plan"], [], "digest", {})
    return pr_flow.coding_preview(tmp_path, remote, issue, "codex")


@pytest.mark.parametrize("label", im.CURRENT)
@pytest.mark.parametrize("host", ["claude", "codex"])
def test_issue_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, label: str, host: str
) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    issue = im.Issue(7, [label], [], "digest", {})
    first = pr_flow.coding_preview(tmp_path, remote, issue, host)
    expected = "strongest" if label == "model:strongest" else "balanced"
    assert first["choices"][0]["tier"] == expected
    assert first["choices"][0]["effort"] == (
        "high" if expected == "strongest" else "medium"
    )
    assert first["planner"] == issue.planner()
    assert json.loads(pr_flow.cmd_model(tmp_path, "plan", host))["tier"] == "strongest"
    user = tmp_path / pr_flow.models.USER
    user.parent.mkdir()
    user.write_text(f'[{host}]\nstrongest = "custom"', encoding="utf-8")
    project = tmp_path / ".agents/workflow.toml"
    project.parent.mkdir()
    project.write_text(
        '[models]\ncode = {tier="strongest", effort="low"}', encoding="utf-8"
    )
    recommended = pr_flow.coding_preview(tmp_path, remote, issue, host)["choices"][0]
    assert recommended["model"] == "custom"
    assert recommended["effort"] == "low"
    assert (
        launch.choices(pr_flow.load_config(tmp_path), host, "balanced")[-1]["effort"]
        == "high"
    )


@pytest.mark.parametrize(
    "actual",
    [
        ("unknown", "medium"),
        ("gpt-6.2-sol", None),
        (None, None),
        ("gpt-6.2-sol", "high"),
    ],
)
def test_verify_entry(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    preview: dict[str, Any],
    actual: tuple[str | None, str | None],
) -> None:
    monkeypatch.setattr(launch.session_settings, "actual", lambda *_: actual)
    with pytest.raises(error, match=r"Expected .*observed .*Work or Resume"):
        launch.verify(tmp_path, preview, None)
    with pytest.raises(error, match="Resolve"):
        launch.verify(tmp_path, preview | {"ready": False}, None)


@pytest.mark.parametrize("action", ["work", "resume"])
def test_controlled_launch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    preview: dict[str, Any],
    action: str,
) -> None:
    monkeypatch.setenv("CODEX_THREAD_ID", "thread")
    calls = []
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "codex.exe"))
    monkeypatch.setattr(
        launch, "interactive", lambda root, args: calls.append((root, args))
    )
    result = json.loads(
        launch.dispatch(tmp_path, preview | {"context": "context"}, action, 1)
    )
    assert result["pending"]
    root, args = calls[0]
    assert root == tmp_path
    assert args[1:-1] == [
        "--model",
        "gpt-6.3-astra",
        "-c",
        'model_reasoning_effort="high"',
    ]
    assert f"{action.capitalize()} GitHub issue #7" in args[-1]
    assert "example/orchard" in args[-1]
    token = args[-1].split("--ticket ")[1].split(".")[0]
    monkeypatch.setattr(
        launch.session_settings, "actual", lambda *_: ("gpt-6.3-astra", "high")
    )
    with pytest.raises(error, match="changed"):
        launch.verify(tmp_path, preview | {"key": "updated"}, token)
    assert json.loads(launch.verify(tmp_path, preview, token))["verified"]
    with pytest.raises(error, match="used"):
        launch.verify(tmp_path, preview, token)
    with pytest.raises(error, match="Expected"):
        launch.verify(tmp_path, preview, None)
    monkeypatch.setattr(
        launch.session_settings, "actual", lambda *_: ("gpt-6.2-sol", "medium")
    )
    assert json.loads(launch.verify(tmp_path, preview, None))["verified"]


def test_ticket_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, preview: dict[str, Any]
) -> None:
    calls = []
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "codex.exe"))
    monkeypatch.setattr(launch, "interactive", lambda _root, args: calls.append(args))
    for action in ("work", "work"):
        launch.dispatch(tmp_path, preview, action, 0)
    first, second = (args[-1].split("--ticket ")[1].split(".")[0] for args in calls)
    assert first != second
    seen = []

    def observe(_host: str, _root: Path, expected: str | None) -> tuple[str, str]:
        seen.append(expected)
        return ("other", "medium")

    monkeypatch.setattr(launch.session_settings, "actual", observe)
    monkeypatch.setenv("CODEX_THREAD_ID", "launched")
    with pytest.raises(error, match="Expected"):
        launch.verify(tmp_path, preview, first)
    assert seen == [launch.session_settings.prompt_hash(calls[0][-1])]
    monkeypatch.setenv("CODEX_THREAD_ID", "fork")
    with pytest.raises(error, match="another session"):
        launch.verify(tmp_path, preview, first)
    monkeypatch.setattr(
        launch.session_settings, "actual", lambda *_: ("gpt-6.2-sol", "medium")
    )
    assert json.loads(launch.verify(tmp_path, preview, second))["verified"]
    monkeypatch.setenv("CODEX_THREAD_ID", "launched")
    assert json.loads(launch.verify(tmp_path, preview, first))["verified"]
    with pytest.raises(error, match="used"):
        launch.verify(tmp_path, preview, first)


def test_unavailable(tmp_path: Path, preview: dict[str, Any]) -> None:
    with pytest.raises(error, match="Install"):
        launch.dispatch(tmp_path, preview, "resume", 0)
    assert not (tmp_path / ".git").exists()


def test_claude_command(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "claude"))
    setting = {"model": "sonnet", "effort": "medium"}
    assert launch.command("claude", setting, "Work", "uuid")[1:] == [
        "--model",
        "sonnet",
        "--effort",
        "medium",
        "--session-id",
        "uuid",
        "Work",
    ]


@pytest.mark.parametrize("action", ["work", "resume"])
def test_changed_requirement_never_submits_work(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    preview: dict[str, Any],
    action: str,
) -> None:
    commands = []
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "codex.exe"))
    monkeypatch.setattr(
        launch, "interactive", lambda _root, args: commands.append(args)
    )
    stale = preview | {"status": "changed", "ready": False}
    assert json.loads(
        launch.dispatch(
            tmp_path,
            stale,
            action,
            0,
            mark_in_progress=lambda: pytest.fail("status set"),
        )
    )["assessment"]
    assert "Assessment only" in commands[0][-1]
    assert "--ticket" not in commands[0][-1]
    with pytest.raises(error, match="Resolve"):
        launch.verify(tmp_path, stale, None)


def test_ticket_expiry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, preview: dict[str, Any]
) -> None:
    token = "b" * 48
    path = launch.receipt(tmp_path, token)
    path.parent.mkdir(parents=True)
    path.write_text(
        json.dumps({"key": preview["key"], "index": 0, "session": "", "expires": 0}),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        launch.session_settings, "actual", lambda *_: ("gpt-6.2-sol", "medium")
    )
    with pytest.raises(error, match="Expired"):
        launch.verify(tmp_path, preview, token)


def test_stale_confirmation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, preview: dict[str, Any]
) -> None:
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    monkeypatch.setattr(
        im, "read", lambda *_: im.Issue(7, ["model:strongest"], [], "digest", {})
    )
    with pytest.raises(pr_flow.FlowError, match="changed"):
        pr_flow.cmd_coding(
            tmp_path,
            7,
            "codex",
            repo=preview["repo"],
            assess=None,
            launch="work",
            verify=False,
            expect=preview["key"],
        )
    assert not (tmp_path / ".git").exists()


@pytest.mark.parametrize("action", ["work", "resume"])
@pytest.mark.parametrize("workflow", ["skill", "prompt", "off"])
def test_launch_workflow(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    preview: dict[str, Any],
    action: str,
    workflow: str,
) -> None:
    commands = []
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "codex.exe"))
    monkeypatch.setattr(
        launch, "interactive", lambda _root, args: commands.append(args)
    )
    stale = preview | {"status": "changed"} if workflow == "off" else preview
    chosen = stale | {"workflow": workflow}
    launch.dispatch(tmp_path, chosen | {"context": "/do-issue 7"}, action, 1)
    prompt = commands[0][-1]
    assert "gpt-6.3-astra" in commands[0]
    if workflow == "off":
        assert prompt == "/do-issue 7"
        assert not (tmp_path / ".git").exists()
        return
    assert ("py-flow:issue-work" in prompt) == (workflow == "skill")
    assert ("workflow its prompt names" in prompt) == (workflow == "prompt")
    assert "--verify --ticket" in prompt
    assert prompt.endswith(": /do-issue 7")


@pytest.mark.parametrize("text", [" ", "--dangerous"])
def test_unwrapped_prompt_refused(
    tmp_path: Path, preview: dict[str, Any], text: str
) -> None:
    with pytest.raises(error, match="prompt"):
        launch.dispatch(
            tmp_path, preview | {"workflow": "off", "context": text}, "work", 0
        )


def test_missing_record(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    session = "0" * 36
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", session)
    issue = im.Issue(7, ["model:balanced"], [], "digest", {})
    claude = pr_flow.coding_preview(tmp_path, remote, issue, "claude")
    with pytest.raises(error, match=r"hook did not run.*plugin is likely off"):
        launch.verify(tmp_path, claude, None)
    monkeypatch.delenv("CLAUDE_CODE_SESSION_ID")
    with pytest.raises(error, match="observed unknown"):
        launch.verify(tmp_path, claude, None)
    record = launch.session_settings.record(session)
    record.parent.mkdir(parents=True)
    record.write_text("{}", encoding="utf-8")
    with pytest.raises(error, match="observed unknown"):
        launch.verify(tmp_path, claude, None)


def test_workflow_option(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, preview: dict[str, Any]
) -> None:
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    issue = im.Issue(7, ["model:balanced+plan"], [], "digest", {})
    monkeypatch.setattr(im, "read", lambda *_: issue)
    monkeypatch.setattr(pr_flow, "set_status", lambda *_: None)
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "codex.exe"))
    commands = []
    monkeypatch.setattr(
        launch, "interactive", lambda _root, args: commands.append(args)
    )
    argv = ["coding", "7", "--host", "codex", "--launch", "work", "--workflow", "off"]
    argv += ["--expect", preview["key"], "--context=/do-issue 7"]
    options = vars(pr_flow.build_parser().parse_args(argv))
    del options["cmd"]
    pr_flow.cmd_coding(tmp_path, **options)
    assert commands[0][-1] == "/do-issue 7"


@pytest.mark.parametrize("action", ["work", "resume", "plan"])
@pytest.mark.parametrize("host", ["claude", "codex"])
@pytest.mark.parametrize("background", [False, True])
def test_launch_status(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action: str,
    host: str,
    *,
    background: bool,
) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    issue = im.Issue(7, ["model:balanced"], [], "digest", {})
    monkeypatch.setattr(im, "read", lambda *_: issue)
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / f"{host}.exe"))
    calls: list[object] = []
    monkeypatch.setattr(launch, "start", lambda *_: calls.append("start") or {})
    monkeypatch.setattr(pr_flow, "set_status", lambda *args: calls.append(args))
    preview = pr_flow.coding_preview(tmp_path, remote, issue, host)
    argv = [
        "coding",
        "7",
        "--host",
        host,
        "--launch",
        action,
        "--expect",
        preview["key"],
    ]
    if background:
        argv.append("--background")
    options = vars(pr_flow.build_parser().parse_args(argv))
    del options["cmd"]
    assert json.loads(pr_flow.cmd_coding(tmp_path, **options))["pending"]
    assert calls == (
        ["start"] if action == "plan" else ["start", (tmp_path, 7, "in-progress")]
    )


@pytest.mark.parametrize("failure", [pr_flow.FlowError, OSError])
def test_status_failure_keeps_launch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    preview: dict[str, Any],
    failure: type[Exception],
) -> None:
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "codex.exe"))
    monkeypatch.setattr(launch, "start", lambda *_: {})
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    monkeypatch.setattr(
        im, "read", lambda *_: im.Issue(7, ["model:balanced+plan"], [], "digest", {})
    )

    def fail_status(*_: object) -> None:
        msg = "permission denied"
        raise failure(msg)

    monkeypatch.setattr(pr_flow, "set_status", fail_status)
    argv = [
        "coding",
        "7",
        "--host",
        "codex",
        "--launch",
        "work",
        "--expect",
        preview["key"],
    ]
    options = vars(pr_flow.build_parser().parse_args(argv))
    del options["cmd"]
    result = json.loads(pr_flow.cmd_coding(tmp_path, **options))
    assert result["pending"]
    assert "Status was not set: permission denied" in result["message"]
    assert len(list((tmp_path / ".git/py-flow-launches").iterdir())) == 1


def started(
    monkeypatch: pytest.MonkeyPatch, text: str, code: int = 0
) -> list[tuple[list[str], dict[str, Any]]]:
    """Stand in for `claude --bg`, writing what it prints to the launcher's file."""
    calls = []

    def run(args: list[str], **options: object) -> object:
        calls.append((args, options))
        cast("IO[bytes]", options["stdout"]).write(text.encode())
        return subprocess.CompletedProcess(args, code)

    monkeypatch.setattr(launch.subprocess, "run", run)
    return calls


@pytest.fixture
def claude(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "claude.exe"))
    monkeypatch.setattr(launch, "interactive", lambda *_: pytest.fail("window opened"))
    issue = im.Issue(7, ["model:balanced"], [], "digest", {})
    data = pr_flow.coding_preview(tmp_path, remote, issue, "claude")
    return data | {"background": True}


def receipts(root: Path) -> list[Path]:
    return list((root / ".git/py-flow-launches").glob("*"))


def test_background_claude(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, claude: dict[str, Any]
) -> None:
    calls = started(
        monkeypatch,
        "Starting background service…\nbackgrounded · 6c509b42 · orchard-7\n",
    )
    monkeypatch.setenv("CLAUDECODE", "1")
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "outer")
    result = json.loads(
        launch.dispatch(tmp_path, claude | {"context": "note"}, "work", 0)
    )
    assert result["session"] == "6c509b42"
    assert "orchard-7" in result["message"]
    ((args, options),) = calls
    assert args[1:-1] == [
        "--model",
        "sonnet",
        "--effort",
        "medium",
        "--bg",
        "--name",
        "orchard-7",
        "--settings",
        '{"worktree": {"bgIsolation": "none"}}',
    ]
    assert args[-1].endswith("Additional context: note")
    assert options["cwd"] == tmp_path
    assert not {"CLAUDECODE", "CLAUDE_CODE_SESSION_ID"} & options["env"].keys()
    assert len(receipts(tmp_path)) == 1


@pytest.mark.parametrize(
    ("output", "reason"),
    [
        (("Workspace not trusted. Run `claude` in C:\\x once.\n", 1), "not trusted"),
        (("something else\n", 0), "no session ID"),
    ],
)
def test_background_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    claude: dict[str, Any],
    output: tuple[str, int],
    reason: str,
) -> None:
    started(monkeypatch, *output)
    with pytest.raises(error, match=reason):
        launch.dispatch(
            tmp_path,
            claude,
            "work",
            0,
            mark_in_progress=lambda: pytest.fail("status set"),
        )
    assert not receipts(tmp_path)


def test_background_timeout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, claude: dict[str, Any]
) -> None:
    def hang(args: list[str], **_options: object) -> None:
        raise subprocess.TimeoutExpired(args, 60)

    monkeypatch.setattr(launch.subprocess, "run", hang)
    with pytest.raises(error, match="Could not start"):
        launch.dispatch(tmp_path, claude, "work", 0)
    assert not receipts(tmp_path)


def test_background_claim(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, claude: dict[str, Any]
) -> None:
    calls = started(monkeypatch, "backgrounded · 6c509b42 · orchard-7\n")
    launch.dispatch(tmp_path, claude, "work", 0)
    prompt = calls[0][0][-1]
    token = prompt.split("--ticket ")[1].split(".")[0]
    seen = []

    def observe(_host: str, _root: Path, expected: str | None) -> tuple[str, str]:
        seen.append(expected)
        return ("claude-sonnet-5-5", "medium")

    monkeypatch.setattr(launch.session_settings, "actual", observe)
    monkeypatch.delenv("CLAUDE_CODE_SESSION_ID", raising=False)
    monkeypatch.setenv("CODEX_THREAD_ID", "other-host")
    with pytest.raises(error, match="Expired, used"):
        launch.verify(tmp_path, claude, token)
    launch.receipt(tmp_path, token).with_suffix(".session").write_text("first")
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "second")
    with pytest.raises(error, match="another session"):
        launch.verify(tmp_path, claude, token)
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "first")
    assert json.loads(launch.verify(tmp_path, claude, token))["verified"]
    assert seen == [launch.session_settings.prompt_hash(prompt)]
    assert not receipts(tmp_path)
    with pytest.raises(error, match="used"):
        launch.verify(tmp_path, claude, token)


def test_background_codex(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, preview: dict[str, Any]
) -> None:
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "codex.exe"))
    monkeypatch.setattr(launch, "interactive", lambda *_: pytest.fail("window opened"))
    monkeypatch.setattr(
        launch.subprocess, "run", lambda *_, **__: pytest.fail("process started")
    )
    result = json.loads(
        launch.dispatch(tmp_path, preview | {"background": True}, "resume", 0)
    )
    thread = result["thread"]
    prompt = thread.pop("prompt")
    assert prompt.startswith("Verify the checkout matches")
    assert "bin/pr-flow.cmd" in prompt
    assert "bin/pr-flow on macOS" in prompt
    assert "same arguments and ticket" in prompt
    assert "--verify --ticket" in prompt
    assert "Stop on failure" in prompt
    assert thread == {
        "cwd": str(tmp_path),
        "model": preview["choices"][0]["model"],
        "effort": "medium",
        "name": "orchard-7",
    }
    assert len(receipts(tmp_path)) == 1


def test_plan_action(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, claude: dict[str, Any]
) -> None:
    calls = started(monkeypatch, "backgrounded · 6c509b42 · orchard-7\n")
    result = json.loads(launch.dispatch(tmp_path, claude, "plan", 0))
    assert "assessment" not in result
    prompt = calls[0][0][-1]
    assert "Plan GitHub issue #7 using py-flow:issue-plan" in prompt
    assert "bin/pr-flow" not in prompt
    assert "Write the plan only" in prompt
    assert "Reuse the existing worktree" not in prompt
    assert "--verify --ticket" in prompt


@pytest.mark.parametrize("action", ["work", "resume", "plan"])
def test_background_changed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, claude: dict[str, Any], action: str
) -> None:
    calls = started(monkeypatch, "backgrounded · 6c509b42 · orchard-7\n")
    stale = claude | {"status": "changed", "ready": False}
    result = json.loads(launch.dispatch(tmp_path, stale, action, 0))
    assert result == {"pending": True, "assessment": True, "session": "6c509b42"}
    assert "Assessment only" in calls[0][0][-1]
    assert not receipts(tmp_path)


def test_background_needs_launch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    issue = im.Issue(7, ["model:balanced"], [], "digest", {})
    monkeypatch.setattr(im, "read", lambda *_: issue)
    argv = ["coding", "7", "--host", "claude", "--background"]
    options = vars(pr_flow.build_parser().parse_args(argv))
    del options["cmd"]
    with pytest.raises(pr_flow.FlowError, match="--launch"):
        pr_flow.cmd_coding(tmp_path, **options)
