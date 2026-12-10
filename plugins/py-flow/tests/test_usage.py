"""Tests for the session token usage report."""

import importlib.util
import json
from pathlib import Path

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
        json.dumps({"agentType": "coder"}), encoding="utf-8"
    )

    agents, issues = usage.collect(tmp_path, "2026-11-01")

    assert agents["main (sonnet-5-5)"].input == 110
    coder = agents["coder (sonnet-5-5)"]
    assert (coder.runs, coder.turns, coder.input, coder.output) == (1, 2, 3020, 70)
    assert (coder.uncached, coder.cache_write, coder.cache_read) == (20, 0, 3000)
    assert issues["96"]["coder"].input == 3020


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
