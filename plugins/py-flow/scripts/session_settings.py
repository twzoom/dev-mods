"""Observe the current coding turn independently of the requested launch settings."""

import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Any

type Settings = tuple[str | None, str | None]
UNKNOWN: Settings = (None, None)


def prompt_hash(prompt: str) -> str:
    """Bind an entire initial instruction, including the action, to a single launch."""
    return hashlib.sha256(prompt.strip().encode()).hexdigest()


def initial_prompt(item: dict[str, Any]) -> str | None:
    """Read actual user input, skipping host-supplied environment and repository context."""
    data = item.get("payload") or {}
    if item.get("type") == "event_msg" and data.get("type") == "user_message":
        return data.get("message")
    if item.get("type") == "response_item" and data.get("role") == "user":
        for block in data.get("content", []):
            text = block.get("text", "")
            if text and not text.startswith(
                (
                    "<environment_context>",
                    "# AGENTS.md instructions",
                    "<permissions instructions>",
                )
            ):
                return text
    return None


def codex(path: Path, session: str, root: Path, ticket: str | None = None) -> Settings:
    """Use only a matching rollout and its active turn, invalidating any reroute."""
    turn = None
    first_prompt = None
    context = UNKNOWN
    settings = UNKNOWN
    with path.open(encoding="utf-8") as stream:
        first = json.loads(next(stream, "{}"))
        if first.get("type") != "session_meta" or first["payload"]["id"] != session:
            return UNKNOWN
        for line in stream:
            item = json.loads(line)
            payload = item.get("payload") or {}
            first_prompt = first_prompt or initial_prompt(item)
            if item.get("type") == "event_msg":
                kind = payload.get("type")
                if kind == "task_started":
                    turn = payload.get("turn_id")
                    context = UNKNOWN
                    settings = UNKNOWN
                elif kind in {
                    "task_complete",
                    "turn_aborted",
                    "model_rerouted",
                    "model_reroute",
                }:
                    turn = None
                    settings = UNKNOWN
            elif item.get("type") == "turn_context":
                settings = UNKNOWN
                context = UNKNOWN
                if (
                    turn
                    and payload.get("turn_id") == turn
                    and Path(payload["cwd"]).resolve() == root.resolve()
                ):
                    context = (payload.get("model"), payload.get("effort"))
            elif (
                item.get("type") == "token_usage_record"
                and turn
                and payload.get("turn_id") == turn
                and payload.get("thread_id") == session
            ):
                observed = payload.get("model")
                settings = (observed, context[1] if observed == context[0] else None)
    return (
        settings if not ticket or prompt_hash(first_prompt or "") == ticket else UNKNOWN
    )


def pending(item: dict[str, Any], call: str, request: dict[str, Any]) -> dict[str, Any]:
    """Return the assistant message that made a tool call, or nothing once the call has its result.

    Tools called in parallel may add their own messages and results after it.
    """
    for block in item["message"]["content"]:
        if not isinstance(block, dict):
            continue
        if item["type"] == "assistant" and block.get("id") == call:
            request = item
        elif block.get("tool_use_id") == call:
            request = {}
    return request


def claude(path: Path, session: str, root: Path, evidence: dict[str, Any]) -> Settings:
    """Match the assistant message requesting this check and the Bash tool's effective effort."""
    request: dict[str, Any] = {}
    first_prompt = None
    prompt_id = None
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            item = json.loads(line)
            if item.get("type") == "user" and item.get("promptId"):
                prompt_id = item["promptId"]
                content = item["message"]["content"]
                if isinstance(content, str) and first_prompt is None:
                    first_prompt = content
            if item.get("type") in {"assistant", "user"}:
                request = pending(item, evidence["tool_use_id"], request)
    if (
        not prompt_id
        or prompt_id != evidence.get("prompt_id")
        or (
            evidence.get("expected")
            and prompt_hash(first_prompt or "") != evidence["expected"]
        )
        or request.get("sessionId") != session
        or request.get("isSidechain")
        or Path(request["cwd"]).resolve() != root.resolve()
    ):
        return UNKNOWN
    message = request["message"]
    for block in message["content"]:
        if (
            block.get("id") == evidence["tool_use_id"]
            and block.get("type") == "tool_use"
            and block.get("name") in {"Bash", "PowerShell"}
            and "--verify" in block["input"]["command"]
        ):
            effort = os.environ.get("CLAUDE_EFFORT")
            if (
                (evidence.get("effort") or {}).get("level") != effort
                or request.get("effort") != effort
                or request.get("perTurnEffort", effort) != effort
            ):
                effort = None
            return message.get("model"), effort
    return UNKNOWN


def actual(host: str, root: Path, ticket: str | None = None) -> Settings:
    """Use current host evidence, never the launch flags or global defaults."""
    try:
        session = os.environ[
            "CODEX_THREAD_ID" if host == "codex" else "CLAUDE_CODE_SESSION_ID"
        ]
        if not re.fullmatch(r"[a-fA-F0-9-]{36}", session):
            return UNKNOWN
        if host == "codex":
            folder = Path(os.getenv("CODEX_HOME", Path.home() / ".codex")) / "sessions"
            (path,) = folder.glob(f"*/*/*/*-{session}.jsonl")
            return codex(path, session, root, ticket)
        return claude_evidence(session, root, ticket)
    except ValueError, OSError, TypeError, KeyError, AttributeError:
        return UNKNOWN


EVIDENCE_TTL = 120


def record(session: str) -> Path:
    """Where the PreToolUse hook leaves its evidence for a session."""
    return Path.home() / ".py-flow" / "verification" / session


def unrecorded() -> bool:
    """Whether the current Claude session is known and the hook left no record for it."""
    session = os.getenv("CLAUDE_CODE_SESSION_ID", "")
    return (
        bool(re.fullmatch(r"[a-fA-F0-9-]{36}", session))
        and not record(session).is_file()
    )


def claude_evidence(session: str, root: Path, expected: str | None) -> Settings:
    """Wait briefly for the matching tool invocation to reach the transcript."""
    receipt = record(session)
    evidence = json.loads(receipt.read_text(encoding="utf-8"))
    receipt.unlink()
    evidence["expected"] = expected
    if (
        evidence["session_id"] != session
        or not 0 <= time.time() - evidence["time"] <= EVIDENCE_TTL
    ):
        return UNKNOWN
    path = Path(evidence["transcript_path"])
    if path.name != f"{session}.jsonl":
        return UNKNOWN
    for _ in range(20):
        result = claude(path, session, root, evidence)
        if result != UNKNOWN:
            return result
        time.sleep(0.2)
    return UNKNOWN


def matches(host: str, expected: str, observed: str | None) -> bool:
    """Match a Claude family alias to a versioned model ID, otherwise require exact equality."""
    if not observed:
        return False
    if host == "claude" and expected in {"opus", "sonnet", "haiku"}:
        return observed == expected or bool(
            re.fullmatch(rf"claude-{expected}(-[0-9]+)+(\[1m\])?", observed)
        )
    return observed == expected
