"""Test the complete preview, confirmation and dispatch without a live write."""

import json
import re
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
    issue = im.Issue(7, ["model:balanced"])
    return pr_flow.coding_preview(tmp_path, remote, issue, "codex")


@pytest.mark.parametrize("label", im.CURRENT)
@pytest.mark.parametrize("host", ["claude", "codex"])
def test_issue_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, label: str, host: str
) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    issue = im.Issue(7, [label])
    first = pr_flow.coding_preview(tmp_path, remote, issue, host)
    expected = "strongest" if label == "model:strongest" else "balanced"
    assert first["choices"][0]["tier"] == expected
    assert first["choices"][0]["effort"] == (
        "high" if expected == "strongest" else "medium"
    )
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
    ("labels", "tier"),
    [
        ([], "balanced"),
        (["model:balanced", "model:strongest"], "balanced"),
        (["model:workhorse"], "balanced"),
        (["model:frontier"], "strongest"),
    ],
)
def test_any_label_starts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, labels: list[str], tier: str
) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    issue = im.Issue(7, labels)
    data = pr_flow.coding_preview(tmp_path, remote, issue, "claude")
    assert not data["ready"]
    assert data["choices"][0]["tier"] == tier
    project = tmp_path / ".agents/workflow.toml"
    project.parent.mkdir()
    project.write_text('[models]\ncode = {tier="strongest"}', encoding="utf-8")
    data = pr_flow.coding_preview(tmp_path, remote, issue, "claude")
    assert data["choices"][0]["tier"] == "strongest"


@pytest.mark.parametrize("action", ["work", "resume"])
def test_controlled_launch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    preview: dict[str, Any],
    action: str,
) -> None:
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


def test_unavailable(tmp_path: Path, preview: dict[str, Any]) -> None:
    with pytest.raises(error, match="Install"):
        launch.dispatch(tmp_path, preview, "resume", 0)
    assert not (tmp_path / ".git").exists()


def test_claude_command(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "claude"))
    setting = {"model": "sonnet", "effort": "medium"}
    assert launch.command("claude", setting, "Work")[1:] == [
        "--model",
        "sonnet",
        "--effort",
        "medium",
        "Work",
    ]


@pytest.mark.parametrize("action", ["work", "resume"])
def test_unclear_label_still_starts_work(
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
    stale = preview | {"status": "conflict", "ready": False}
    launch.dispatch(tmp_path, stale, action, 0)
    assert "using py-flow:issue-work" in commands[0][-1]


def test_stale_confirmation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, preview: dict[str, Any]
) -> None:
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    monkeypatch.setattr(im, "read", lambda *_: im.Issue(7, ["model:strongest"]))
    with pytest.raises(pr_flow.FlowError, match="changed"):
        pr_flow.cmd_coding(
            tmp_path,
            7,
            "codex",
            repo=preview["repo"],
            launch="work",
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
    stale = preview | {"status": "conflict"} if workflow == "off" else preview
    chosen = stale | {"workflow": workflow}
    launch.dispatch(tmp_path, chosen | {"context": "/do-issue 7"}, action, 1)
    prompt = commands[0][-1]
    assert "gpt-6.3-astra" in commands[0]
    if workflow == "off":
        assert prompt == "/do-issue 7"
        return
    assert ("py-flow:issue-work" in prompt) == (workflow == "skill")
    assert ("workflow its prompt names" in prompt) == (workflow == "prompt")
    assert prompt.endswith(": /do-issue 7")


@pytest.mark.parametrize("text", [" ", "--dangerous"])
def test_unwrapped_prompt_refused(
    tmp_path: Path, preview: dict[str, Any], text: str
) -> None:
    with pytest.raises(error, match="prompt"):
        launch.dispatch(
            tmp_path, preview | {"workflow": "off", "context": text}, "work", 0
        )


def test_workflow_option(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, preview: dict[str, Any]
) -> None:
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    issue = im.Issue(7, ["model:balanced"])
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
    issue = im.Issue(7, ["model:balanced"])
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
    monkeypatch.setattr(im, "read", lambda *_: im.Issue(7, ["model:balanced"]))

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
    issue = im.Issue(7, ["model:balanced"])
    data = pr_flow.coding_preview(tmp_path, remote, issue, "claude")
    return data | {"background": True}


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


def test_background_timeout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, claude: dict[str, Any]
) -> None:
    def hang(args: list[str], **_options: object) -> None:
        raise subprocess.TimeoutExpired(args, 60)

    monkeypatch.setattr(launch.subprocess, "run", hang)
    with pytest.raises(error, match="Could not start"):
        launch.dispatch(tmp_path, claude, "work", 0)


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
    assert prompt.startswith("Resume GitHub issue #7 of example/orchard using")
    assert "bin/pr-flow.cmd" in prompt
    assert "bin/pr-flow on macOS" in prompt
    assert "with the same arguments. Reuse" in prompt
    assert "--verify" not in prompt
    assert thread == {
        "cwd": str(tmp_path),
        "model": preview["choices"][0]["model"],
        "effort": "medium",
        "name": "orchard-7",
    }


def test_plan_action(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, claude: dict[str, Any]
) -> None:
    calls = started(monkeypatch, "backgrounded · 6c509b42 · orchard-7\n")
    launch.dispatch(tmp_path, claude, "plan", 0)
    prompt = calls[0][0][-1]
    assert "Plan GitHub issue #7 of example/orchard using py-flow:issue-plan" in prompt
    assert "bin/pr-flow" not in prompt
    assert "Write the plan only" in prompt
    assert "Reuse the existing worktree" not in prompt


@pytest.mark.parametrize("action", ["work", "resume", "plan"])
def test_background_with_an_unclear_label(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, claude: dict[str, Any], action: str
) -> None:
    calls = started(monkeypatch, "backgrounded · 6c509b42 · orchard-7\n")
    stale = claude | {"status": "conflict", "ready": False}
    result = json.loads(launch.dispatch(tmp_path, stale, action, 0))
    assert result["session"] == "6c509b42"
    assert f"{action.capitalize()} GitHub issue #7" in calls[0][0][-1]


def test_background_needs_launch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    issue = im.Issue(7, ["model:balanced"])
    monkeypatch.setattr(im, "read", lambda *_: issue)
    argv = ["coding", "7", "--host", "claude", "--background"]
    options = vars(pr_flow.build_parser().parse_args(argv))
    del options["cmd"]
    with pytest.raises(pr_flow.FlowError, match="--launch"):
        pr_flow.cmd_coding(tmp_path, **options)


PROMPT = "--not \"an option\"\n/slash 'and' $HOME %PATH%\n"


def session(root: Path, *argv: str) -> dict[str, Any]:
    argv = ("session", "--repo", "example/orchard", *argv)
    options = vars(pr_flow.build_parser().parse_args(argv))
    del options["cmd"]
    return json.loads(pr_flow.cmd_session(root, **options))


@pytest.mark.parametrize(
    ("words", "text"),
    [
        ([f"--prompt={PROMPT}"], PROMPT),
        (["--prompt=Look", "--context=Files: a"], "Look\n\nFiles: a"),
        (["--context=Files: a"], "Files: a"),
        (["--prompt= \n"], None),
        ([], None),
    ],
)
def test_session_claude(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, words: list[str], text: str | None
) -> None:
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "claude.exe"))
    calls = started(monkeypatch, "backgrounded · 6c509b42 · orchard: x\n")
    result = session(tmp_path, "--host", "claude", *words)
    assert result == {"pending": True, "session": "6c509b42"}
    ((args, options),) = calls
    assert args[1:3] == ["--bg", "--name"]
    assert args[4:6] == ["--settings", launch.BACKGROUND]
    # Also an empty session has them for its first message.
    assert args[6:8] == ["--append-system-prompt", launch.STANDING]
    assert args[8:] == ([] if text is None else ["--", text])
    assert options["cwd"] == tmp_path


@pytest.mark.parametrize("prompt", [PROMPT, ""])
def test_session_codex(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, prompt: str
) -> None:
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "codex.exe"))
    result = session(tmp_path, "--host", "codex", f"--prompt={prompt}")
    name = launch.session_name("orchard", prompt)
    # Without a model and an effort Codex uses its own.
    thread = {
        "cwd": str(tmp_path),
        "prompt": prompt,
        "name": name,
        "instructions": launch.STANDING,
    }
    assert result == {"pending": True, "thread": thread}


@pytest.mark.parametrize(
    "chosen",
    [
        {"model": "opus"},
        {"effort": "low"},
        {"model": "gpt-6.2-sol", "effort": "xhigh"},
    ],
)
def test_session_choice(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, chosen: dict[str, str]
) -> None:
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    monkeypatch.setattr(launch.shutil, "which", lambda name: str(tmp_path / name))
    calls = started(monkeypatch, "backgrounded · 6c509b42 · orchard: x\n")
    options = [f"--{key}={value}" for key, value in chosen.items()]
    session(tmp_path, "--host", "claude", "--prompt=-x", *options)
    ((args, _),) = calls
    given = [word for key, value in chosen.items() for word in (f"--{key}", value)]
    assert args[8:] == [*given, "--", "-x"]
    thread = session(tmp_path, "--host", "codex", *options)["thread"]
    assert {key: thread[key] for key in thread if key in {"model", "effort"}} == chosen


@pytest.mark.parametrize("option", ["--model=-x", "--model=a b", "--effort=High"])
def test_session_choice_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, option: str
) -> None:
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    monkeypatch.setattr(launch.shutil, "which", lambda name: str(tmp_path / name))
    calls = started(monkeypatch, "")
    with pytest.raises(error, match="Invalid model or effort"):
        session(tmp_path, "--host", "claude", option)
    assert not calls


@pytest.mark.parametrize(
    ("prompt", "name"),
    [
        ("", "orchard: New session"),
        ("Files only\r\nmore", "orchard: Files only"),
        ("\n \n\tPrune  the\x1b tree\n", "orchard: Prune the tree"),
        ("7", "orchard: 7"),
        # The name of an empty session is only for one.
        (" New session", "orchard: New session…"),
        ("x" * 61, f"orchard: {'x' * 59}…"),
    ],
)
def test_session_name(prompt: str, name: str) -> None:
    assert launch.session_name("orchard", prompt) == name


def test_standing_instructions_name_real_skills() -> None:
    skills = Path(__file__).parents[1] / "skills"
    named = set(re.findall(r"py-flow:([\w-]+)", launch.STANDING))
    assert named == {"issue-creation", "issue-work"}
    assert all((skills / name / "SKILL.md").is_file() for name in named)


def test_standing_instructions_start_a_requested_issue() -> None:
    assert '"make a bug issue for this", asks for the change too' in launch.STANDING
    assert "Asking for an issue is by itself no request to leave it" in launch.STANDING
    # Read as an exception, this left every requested issue unstarted.
    assert "only to create an issue" not in launch.STANDING


def test_session_name_of_files() -> None:
    assert launch.session_name("orchard", "", "Files: a") == "orchard: Shared files"


def test_session_refused(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    other = pr_flow.github_repo.Remote("github.com", "example", "other")
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: other)
    with pytest.raises(pr_flow.FlowError, match="mismatch"):
        session(tmp_path, "--host", "claude")
    monkeypatch.setattr(pr_flow.github_repo, "origin", lambda _: remote)
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "claude.cmd"))
    with pytest.raises(error, match="Install claude"):
        session(tmp_path, "--host", "claude")
