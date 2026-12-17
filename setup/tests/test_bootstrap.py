"""Tests for merging the shared settings and a profile into the user settings."""

import importlib.util
import json
from pathlib import Path
from typing import Any

import pytest

SCRIPT = Path(__file__).parents[1] / "bootstrap.py"
_spec = importlib.util.spec_from_file_location("bootstrap", SCRIPT)
assert _spec is not None
assert _spec.loader is not None
bootstrap = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bootstrap)

CACHE = "cache-tax@claude-code-mods"
GH = "gh-status@claude-mods"
PY = "py-flow@claude-mods"
COMPANY_LINE = {"type": "command", "command": "company-status"}


def settings(folder: Path) -> dict[str, Any]:
    return json.loads((folder / "settings.json").read_text(encoding="utf-8"))


def write_settings(folder: Path, data: object) -> str:
    text = json.dumps(data)
    (folder / "settings.json").write_text(text, encoding="utf-8")
    return text


def run(folder: Path, profile: str, *args: str) -> int:
    return bootstrap.main(["--profile", profile, "--claude-dir", str(folder), *args])


def test_merge_fills_gaps_and_profile_values_win() -> None:
    current = {"a": 1, "nested": {"mine": True, "forced": "old"}, "list": [1]}
    base = {"a": 2, "b": 3, "nested": {"added": 1}, "list": [2]}
    profile = {"nested": {"forced": "new"}}

    merged = bootstrap.merge(current, base, profile)

    assert merged == {
        "a": 1,
        "b": 3,
        "nested": {"mine": True, "forced": "new", "added": 1},
        "list": [1],
    }
    assert current["nested"] == {"mine": True, "forced": "old"}
    assert bootstrap.changes(current, merged) == [
        'set nested.forced: "old" -> "new"',
        "add nested.added = 1",
        "add b = 3",
    ]
    assert bootstrap.kept(merged, base) == [
        "keep a = 1 (shared: 2)",
        "keep list = [1] (shared: [2])",
    ]


def test_personal_on_a_new_machine(tmp_path: Path) -> None:
    assert run(tmp_path, "personal") == 0

    result = settings(tmp_path)
    script = tmp_path / "statusline.py"
    assert script.read_bytes() == (SCRIPT.parent / "statusline.py").read_bytes()
    assert result["statusLine"]["command"].endswith(f'"{script.resolve().as_posix()}"')
    assert result["pluginConfigs"][CACHE]["options"]["autoWarm"] == "on"
    assert result["pluginConfigs"][GH]["options"]["workPrompt"] == (
        "/py-flow:issue-work #{number}"
    )
    assert result["pluginConfigs"][GH]["options"]["resumePrompt"] == (
        "/py-flow:issue-work resume #{number}"
    )
    assert result["pluginConfigs"][GH]["options"]["planPrompt"] == (
        "/py-flow:issue-plan #{number}"
    )
    assert result["enabledPlugins"]["py-flow@claude-mods"] is True
    assert result["extraKnownMarketplaces"]["claude-mods"]["source"]["repo"] == (
        "twzoom/dev-mods"
    )
    assert not list(tmp_path.glob("*.bak.*"))


def test_work_never_touches_the_status_line(tmp_path: Path) -> None:
    write_settings(
        tmp_path,
        {
            "statusLine": COMPANY_LINE,
            "model": "x",
            "pluginConfigs": {CACHE: {"options": {"autoWarm": "on"}}},
        },
    )

    assert run(tmp_path, "work") == 0

    result = settings(tmp_path)
    assert result["statusLine"] == COMPANY_LINE
    assert result["model"] == "x"
    assert result["pluginConfigs"][CACHE]["options"]["autoWarm"] == "off"
    assert not (tmp_path / "statusline.py").exists()


@pytest.mark.parametrize(("profile", "expected"), [("personal", True), ("work", False)])
def test_the_profile_sets_py_flow_ci(
    tmp_path: Path, profile: str, *, expected: bool
) -> None:
    write_settings(tmp_path, {"pluginConfigs": {PY: {"options": {"ci": not expected}}}})

    assert run(tmp_path, profile) == 0

    assert settings(tmp_path)["pluginConfigs"][PY]["options"]["ci"] is expected


def test_work_adds_no_status_line(tmp_path: Path) -> None:
    assert run(tmp_path, "work") == 0

    assert "statusLine" not in settings(tmp_path)


def test_personal_replaces_the_status_line_after_a_backup(tmp_path: Path) -> None:
    old = write_settings(tmp_path, {"statusLine": COMPANY_LINE, "env": {"A": "1"}})

    assert run(tmp_path, "personal") == 0

    assert "statusline.py" in settings(tmp_path)["statusLine"]["command"]
    assert settings(tmp_path)["env"] == {"A": "1"}
    [backup] = tmp_path.glob("settings.json.bak.*")
    assert backup.read_text(encoding="utf-8") == old


def test_a_second_run_changes_nothing(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert run(tmp_path, "personal") == 0
    capsys.readouterr()

    assert run(tmp_path, "personal") == 0

    assert "nothing to change" in capsys.readouterr().out
    assert not list(tmp_path.glob("*.bak.*"))


def test_dry_run_writes_nothing(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    old = write_settings(tmp_path, {})

    assert run(tmp_path, "personal", "--dry-run") == 0

    out = capsys.readouterr().out
    assert "add enabledPlugins" in out
    assert "would write" in out
    assert [path.name for path in tmp_path.iterdir()] == ["settings.json"]
    assert (tmp_path / "settings.json").read_text(encoding="utf-8") == old


def test_backups_never_overwrite_each_other(tmp_path: Path) -> None:
    path = tmp_path / "settings.json"
    path.write_text("{}", encoding="utf-8")

    first, second = bootstrap.back_up(path), bootstrap.back_up(path)

    assert first != second


@pytest.mark.parametrize("text", ["{broken", "[1]"])
def test_unreadable_settings_are_left_alone(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], text: str
) -> None:
    (tmp_path / "settings.json").write_text(text, encoding="utf-8")

    assert run(tmp_path, "personal") == 1

    assert capsys.readouterr().err.startswith("bootstrap: ")
    assert [path.name for path in tmp_path.iterdir()] == ["settings.json"]


def test_shared_setup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    for key in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(key, str(tmp_path))
    folder = tmp_path / ".claude"
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(folder))
    monkeypatch.setattr(
        bootstrap.shutil, "which", {"uv": "uv", "git": "git", "gh": "gh"}.get
    )
    assert bootstrap.main(["--shared", "--dry-run"]) == 0
    assert not list(tmp_path.iterdir())
    preview = capsys.readouterr().out
    folder.mkdir()
    original = write_settings(folder, {"custom": True})
    for _ in range(2):
        assert bootstrap.main(["--shared"]) == 0
        assert capsys.readouterr().out == preview
        assert list(tmp_path.rglob("*")) == [folder, folder / "settings.json"]
        assert (folder / "settings.json").read_text(encoding="utf-8") == original


def test_shared_missing_tool(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(bootstrap.shutil, "which", {"uv": "uv", "git": "git"}.get)
    assert bootstrap.main(["--shared"]) == 1
    assert "gh: missing" in capsys.readouterr().out


def test_work_login_names_a_host(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert run(tmp_path, "work", "--dry-run") == 0

    assert "gh auth login --hostname <your GitHub host>" in capsys.readouterr().out


def test_the_shared_settings_hold_nothing_personal_to_a_machine() -> None:
    base = bootstrap.read_settings(SCRIPT.parent / "settings.base.json")

    assert set(base) == {"extraKnownMarketplaces", "enabledPlugins", "pluginConfigs"}
    marketplaces = {name.partition("@")[2] for name in base["enabledPlugins"]}
    assert marketplaces == set(base["extraKnownMarketplaces"])


def test_checkout_consent(tmp_path: Path) -> None:
    key = "CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR"
    bootstrap.bootstrap("personal", tmp_path, dry_run=False)
    bootstrap.bootstrap("personal", tmp_path, dry_run=True, restore_directory=True)
    assert key not in settings(tmp_path).get("env", {})
    bootstrap.bootstrap("personal", tmp_path, dry_run=False, restore_directory=True)
    assert settings(tmp_path)["env"][key] == "1"
