"""Tests for the session token usage report."""

import importlib.util
import json
from pathlib import Path

import pytest

SCRIPT = Path(__file__).parents[1] / "scripts" / "usage.py"
_spec = importlib.util.spec_from_file_location("usage", SCRIPT)
assert _spec is not None
assert _spec.loader is not None
usage = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(usage)


def _assistant(message_id: str, cache_read: int, output: int) -> dict[str, object]:
    return {
        "type": "assistant",
        "timestamp": "2026-11-28T10:00:00Z",
        "message": {
            "id": message_id,
            "model": "claude-sonnet-5-5",
            "usage": {
                "input_tokens": 10,
                "cache_read_input_tokens": cache_read,
                "output_tokens": output,
            },
        },
    }


def _write(path: Path, prompt: str, *entries: dict[str, object]) -> None:
    first = {
        "type": "user",
        "timestamp": "2026-11-28T09:00:00Z",
        "message": {"content": prompt},
    }
    path.write_text(
        "\n".join(json.dumps(entry) for entry in (first, *entries)), encoding="utf-8"
    )


def test_counts_each_message_once_and_groups_by_agent_and_issue(tmp_path: Path) -> None:
    _write(tmp_path / "s1.jsonl", "start 96", _assistant("m1", 100, 5))
    subagents = tmp_path / "s1" / "subagents"
    subagents.mkdir(parents=True)
    _write(
        subagents / "agent-a.jsonl",
        r"Implement plan C:\x\.claude\plans\96-2.md",
        _assistant("c1", 1000, 50),
        _assistant("c1", 1000, 50),
        _assistant("c2", 2000, 20),
    )
    (subagents / "agent-a.meta.json").write_text(
        json.dumps({"agentType": "coder"}, indent=2), encoding="utf-8"
    )

    agents, issues = usage.collect(tmp_path, "2026-11-01")

    assert agents["main (sonnet-5-5)"].input == 110
    coder = agents["coder (sonnet-5-5)"]
    assert (coder.runs, coder.turns, coder.input, coder.output) == (1, 2, 3020, 70)
    assert (coder.uncached, coder.cache_write, coder.cache_read) == (20, 0, 3000)
    assert issues["96"]["coder"].input == 3020


def _call(name: str, **values: str) -> dict[str, object]:
    entry = _assistant("t", 0, 0)
    entry["message"] = {
        "id": "t",
        "content": [{"type": "tool_use", "name": name, "input": values}],
    }
    return entry


def _command(name: str, args: str) -> str:
    return (
        f"<command-message>{name}</command-message>\n"
        f"<command-name>/{name}</command-name>\n<command-args>{args}</command-args>"
    )


@pytest.mark.parametrize(
    ("prompt", "entries", "issue"),
    [
        (_command("py-flow:issue-work", "#69"), (), "69"),
        (_command("py-flow:issue-plan", "7"), (), "7"),
        ("go", (_call("Skill", skill="py-flow:issue-work", args="#8"),), "8"),
        (
            "go",
            (
                _call("Bash", command="pr-flow issue 3"),
                _call("PowerShell", command=r"& 'C:\x\bin\pr-flow.cmd' start 4 a"),
                _call("Bash", command="pr-flow sweep && pr-flow check 4"),
            ),
            "4",
        ),
        (
            "go",
            (
                _call("Bash", command="pr-flow issue 5"),
                _call("Bash", command="pr-flow issue 6"),
            ),
            "5",
        ),
        (_command("clear", "9"), (), "?"),
    ],
)
def test_main_session_issue(
    tmp_path: Path, prompt: str, entries: tuple[dict[str, object], ...], issue: str
) -> None:
    _write(tmp_path / "s1.jsonl", prompt, *entries, _assistant("m1", 100, 5))

    _, issues = usage.collect(tmp_path, "")

    assert list(issues) == [issue]
    assert issues[issue]["main"].input == 110


@pytest.mark.parametrize(
    ("session", "prompt", "issue"),
    [
        (_command("py-flow:issue-work", "69"), "compare with #75", "69"),
        ("go", r"Review C:\x\.claude\plans\70.md", "70"),
        ("go", "no number", "?"),
    ],
)
def test_subagent_issue(tmp_path: Path, session: str, prompt: str, issue: str) -> None:
    _write(tmp_path / "s1.jsonl", session, _assistant("m1", 100, 5))
    subagents = tmp_path / "s1" / "subagents"
    subagents.mkdir(parents=True)
    _write(subagents / "agent-a.jsonl", prompt, _assistant("c1", 1000, 50))
    (subagents / "agent-a.meta.json").write_text("{}", encoding="utf-8")

    _, issues = usage.collect(tmp_path, "")

    assert issues[issue]["?"].input == 1010


def test_issue_table_shows_output_beside_input() -> None:
    row = usage.Usage(1, 1, 2_000_000, 0, 0, 500_000)

    lines = usage.report({"main (x)": row}, {"69": {"main": row}}, by_issue=True)

    assert lines[-1].split() == [
        "#69",
        "2.0M",
        "in",
        "0.5M",
        "out",
        "main",
        "1x",
        "2.0M",
    ]


def test_malformed_agent_metadata(tmp_path: Path) -> None:
    path = tmp_path / "agent.meta.json"
    for content in ("{", "[]", '{"agentType": []}'):
        path.write_text(content, encoding="utf-8")
        assert usage.claude_agent(path) == "?"


def test_skips_sessions_before_since(tmp_path: Path) -> None:
    _write(tmp_path / "s1.jsonl", "hello", _assistant("m1", 100, 5))

    agents, _ = usage.collect(tmp_path, "2026-12-01")

    assert not agents


def test_issue_of_reads_worktree_hash_and_word_forms() -> None:
    assert usage.issue_of(r"Worktree: C:\x\.claude\worktrees\40 (branch)") == "40"
    assert usage.issue_of("Verify #93 fixes") == "93"
    assert usage.issue_of("Plan GitHub issue 72.") == "72"
    assert usage.issue_of("no number here") == "?"


def test_transcript_folder_is_named_after_the_project_path() -> None:
    folder = usage.transcript_folder(Path("/home/a/my_project.x"))
    assert folder.parent == Path.home() / ".claude" / "projects"
    assert folder.name.endswith("home-a-my-project-x")


def _rollout(folder: Path, session: str, root: Path, *events: dict) -> Path:
    path = folder / f"rollout-date-{session}.jsonl"
    meta = {
        "type": "session_meta",
        "timestamp": "2026-11-28T10:00:00Z",
        "payload": {"cwd": str(root), "id": session},
    }
    path.write_text("\n".join(map(json.dumps, (meta, *events))), encoding="utf-8")
    return path


def _tokens(**counts: object) -> dict:
    return {
        "type": "event_msg",
        "payload": {"type": "token_count", "info": {"total_token_usage": counts}},
    }


def test_codex_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    folder = tmp_path / "sessions" / "2026"
    folder.mkdir(parents=True)
    root = usage.repo_root()
    last = _tokens(input_tokens=20, cached_input_tokens=10, output_tokens=4)
    _rollout(
        folder,
        "a",
        root,
        _tokens(input_tokens=8, output_tokens=1),
        last,
        last,
        _tokens(input_tokens=True, output_tokens=0),
    )
    _rollout(folder, "b", root, _tokens(input_tokens=0, output_tokens=0))
    _rollout(folder, "c", root, _tokens(input_tokens=-1, output_tokens=0))
    _rollout(folder, "d", tmp_path, last)
    _rollout(
        folder,
        "e",
        root,
        last,
        {"type": "turn_context", "payload": {"cwd": str(tmp_path)}},
    )
    _rollout(folder, "f", root, last).rename(folder / "rollout-other-g.jsonl")
    _rollout(folder, "h", root, last)
    _rollout(folder.parent, "h", root, last)
    assert usage.main(["--host", "codex"]) == 0
    assert capsys.readouterr().out.splitlines()[1:] == [
        "a  20  10  4",
        "b  0  unavailable  0",
        "c  unavailable",
    ]
    assert usage.main(["--host", "codex", "--since", "2026-12-01"]) == 0
    assert capsys.readouterr().out == "Codex usage unavailable\n"


def test_claude_missing_and_zero(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    args = ["--project", str(tmp_path)]
    path = tmp_path / "s.jsonl"
    path.write_text("[]\n{\n", encoding="utf-8")
    assert usage.main(args) == 0
    assert capsys.readouterr().out == "Claude usage unavailable\n"
    bad: dict[str, object] = {
        "type": "assistant",
        "message": {"id": "a", "usage": {"input_tokens": "bad", "output_tokens": 0}},
    }
    zero: dict[str, object] = {
        "type": "assistant",
        "message": {
            "id": "a",
            "model": "claude-test",
            "usage": {"input_tokens": 0, "output_tokens": 0},
        },
    }
    _write(path, "hello", bad, zero)
    assert usage.main(args) == 0
    assert capsys.readouterr().out.splitlines()[1].split() == [
        "main",
        "(test)",
        "1",
        "1",
        "0.0M",
        "0.0M",
        "0.0M",
        "0.0M",
    ]


def test_codex_issues(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    root = usage.repo_root()
    tokens = _tokens(input_tokens=20, cached_input_tokens=15, output_tokens=4)
    prompt = {
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "user",
            "content": [
                {
                    "type": "input_text",
                    "text": "Work https://github.com/example/project/issues/42",
                }
            ],
        },
    }
    command = {
        "type": "response_item",
        "payload": {"type": "custom_tool_call", "input": "pr-flow paths 17"},
    }
    _rollout(tmp_path, "main", root, prompt, command, tokens, tokens)
    _rollout(tmp_path, "other", root, command, tokens)
    _rollout(tmp_path, "missing", root, prompt)
    for name, parent in [
        ("review", "main"),
        ("nested", "review"),
        ("orphan", "absent"),
        ("cycle", "cycle"),
    ]:
        path = _rollout(tmp_path, name, root, command, tokens)
        rows = list(usage.records(path))
        rows[0]["payload"]["source"] = {
            "subagent": {
                "thread_spawn": {
                    "parent_thread_id": parent,
                    "agent_path": f"/root/{name}",
                }
            }
        }
        path.write_text("\n".join(map(json.dumps, rows)), encoding="utf-8")
    assert usage.main(["--host", "codex", "--project", str(tmp_path), "--issues"]) == 0
    assert capsys.readouterr().out.splitlines()[-3:] == [
        "#?  40 in  8 out  cycle 1x 20  orphan 1x 20",
        "#17  20 in  4 out  main 1x 20",
        "#42  60 in  12 out  main 1x 20  nested 1x 20  review 1x 20",
    ]


def _json(
    capsys: pytest.CaptureFixture[str], host: str, project: Path
) -> dict[str, object]:
    assert usage.main(["--json", "--host", host, "--project", str(project)]) == 0
    return json.loads(capsys.readouterr().out)


def test_json_claude(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    _write(
        tmp_path / "s1.jsonl",
        _command("py-flow:issue-work", "104"),
        _assistant("m1", 100, 5),
    )
    assert _json(capsys, "claude", tmp_path) == {
        "v": 1,
        "host": "claude",
        "since": "",
        "issues": [
            {
                "issue": "104",
                "input": 110,
                "output": 5,
                "agents": [{"agent": "main", "runs": 1, "input": 110, "output": 5}],
            }
        ],
    }


def test_json_codex(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    command = {
        "type": "response_item",
        "payload": {"type": "custom_tool_call", "input": "pr-flow paths 17"},
    }
    tokens = _tokens(input_tokens=20, cached_input_tokens=15, output_tokens=4)
    _rollout(tmp_path, "a", usage.repo_root(), command, tokens)
    result = _json(capsys, "codex", tmp_path)
    assert result["host"] == "codex"
    assert result["issues"] == [
        {
            "issue": "17",
            "input": 20,
            "output": 4,
            "agents": [{"agent": "main", "runs": 1, "input": 20, "output": 4}],
        }
    ]


@pytest.mark.parametrize("host", ["claude", "codex"])
def test_json_empty(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], host: str
) -> None:
    assert _json(capsys, host, tmp_path)["issues"] == []
