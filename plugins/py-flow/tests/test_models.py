"""Tests for the model and effort of each role."""

import json
from pathlib import Path

import pytest

from tests.test_pr_flow import pr_flow

models = pr_flow.models
Config = pr_flow.workflow_config.Config
RoleModel = pr_flow.workflow_config.RoleModel

CLAUDE = {
    "plan": ("opus", "high"),
    "review": ("opus", "high"),
    "code": ("sonnet", "medium"),
    "research": ("haiku", "medium"),
}
CODEX = {
    "plan": ("gpt-6.3-astra", "high"),
    "review": ("gpt-6.3-astra", "high"),
    "code": ("gpt-6.2-sol", "medium"),
    "research": ("gpt-6-luna", "high"),
}


def _user(tmp_path: Path, text: str) -> Path:
    path = tmp_path / "models.toml"
    path.write_text(text, encoding="utf-8")
    return path


@pytest.mark.parametrize("role", CLAUDE)
def test_defaults(tmp_path: Path, role: str) -> None:
    user = tmp_path / "missing.toml"
    claude = models.resolve(Config(), role, "claude", user)
    assert (claude["model"], claude["effort"]) == CLAUDE[role]
    codex = models.resolve(Config(), role, "codex", user)
    assert (codex["model"], codex["effort"]) == CODEX[role]


def test_unknown_host(tmp_path: Path) -> None:
    config = Config(models={"review": RoleModel("fast", "high")})
    assert models.resolve(config, "review", None, _user(tmp_path, "[bad")) == {
        "role": "review",
        "tier": "fast",
        "model": None,
        "effort": None,
    }


def test_user_override(tmp_path: Path) -> None:
    user = _user(
        tmp_path,
        '[claude]\nstrongest = "sonnet"\n'
        '[codex]\nfast = { model = "m", effort = "low" }\nbalanced = { effort = "high" }\n',
    )
    plan = models.resolve(Config(), "plan", "claude", user)
    assert (plan["model"], plan["effort"]) == ("sonnet", "high")
    assert models.resolve(Config(), "code", "claude", user)["model"] == "sonnet"
    assert models.resolve(Config(), "research", "claude", user)["model"] == "haiku"
    fast = models.resolve(Config(), "research", "codex", user)
    assert (fast["model"], fast["effort"]) == ("m", "low")
    code = models.resolve(Config(), "code", "codex", user)
    assert (code["model"], code["effort"]) == ("gpt-6.2-sol", "high")


@pytest.mark.parametrize(
    ("text", "error"),
    [
        ('[claude]\nstrongest = "claude-opus-5-5"\n', "claude.strongest"),
        ('[claude]\nbest = "opus"\n', "claude.best: unknown tier"),
        ('[gemini]\nfast = "x"\n', "gemini: unknown host"),
        ('claude = "opus"\n', "claude: must be a table"),
        ("[codex]\nfast = 1\n", "codex.fast.model: must be a non-empty string"),
        ('[codex]\nfast = { name = "x" }\n', "codex.fast.name: unknown key"),
        ("[codex\n", "models.toml: "),
    ],
)
def test_invalid_user_override(tmp_path: Path, text: str, error: str) -> None:
    with pytest.raises(models.ModelError) as raised:
        models.resolve(Config(), "plan", "claude", _user(tmp_path, text))
    message = str(raised.value)
    assert "models.toml: " in message
    assert error in message
    assert "\n" not in message


def test_role_effort(tmp_path: Path) -> None:
    config = Config(models={"review": RoleModel("strongest", "xhigh")})
    for host in ("claude", "codex"):
        review = models.resolve(config, "review", host, tmp_path / "missing.toml")
        assert review["effort"] == "xhigh"


@pytest.mark.parametrize(
    "case",
    [
        ([], "1", "opus"),
        ([], "", None),
        (["--host", "codex"], "1", "gpt-6.3-astra"),
    ],
)
def test_model_command(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    case: tuple[list[str], str, str | None],
) -> None:
    args, claudecode, model = case
    monkeypatch.setattr(pr_flow, "project_root", lambda: tmp_path)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setenv("CLAUDECODE", claudecode)
    assert pr_flow.main(["model", "review", *args]) == 0
    assert json.loads(capsys.readouterr().out)["model"] == model
