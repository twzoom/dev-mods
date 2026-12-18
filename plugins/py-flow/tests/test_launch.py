"""Test the complete preview, confirmation, dispatch and session gate without a live write."""

import json
from pathlib import Path
from typing import Any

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
    calls = []
    monkeypatch.setattr(launch.shutil, "which", lambda _: str(tmp_path / "codex.exe"))
    monkeypatch.setattr(
        launch, "interactive", lambda root, args: calls.append((root, args))
    )
    result = json.loads(launch.dispatch(tmp_path, preview, action, 1, "context"))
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


def test_unavailable(tmp_path: Path, preview: dict[str, Any]) -> None:
    with pytest.raises(error, match="Install"):
        launch.dispatch(tmp_path, preview, "resume", 0, "")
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
