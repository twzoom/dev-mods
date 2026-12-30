"""Best-effort dashboard invalidations for successful GitHub changes."""

import contextlib
import hashlib
import json
import os
import re
import tempfile
from pathlib import Path

PHASES = {"plan-review", "code-review", "mockups"}


def event_directory() -> Path:
    """Return the dashboard event directory for this user."""
    return Path.home() / ".dev-mods" / "events" / "pr-flow"


def session_key() -> str | None:
    """Match one host's hook identity. Inherited IDs from two hosts are ambiguous."""
    claude = os.getenv("CLAUDE_CODE_SESSION_ID")
    codex = os.getenv("CODEX_THREAD_ID")
    if bool(claude) == bool(codex):
        return None
    if not re.fullmatch(r"[\w-]{1,128}", claude or codex or "", re.ASCII):
        return None
    return f"claude:{claude}" if claude else f"codex:{codex}"


def notify(repo: str, number: int, kind: str, *, session: str | None = None) -> None:
    """Replace the latest note for this repo and kind without exposing issue text."""
    if not re.fullmatch(r"[\w.-]+/[\w.-]+/[\w.-]+", repo) or number < 1:
        return
    if kind not in {"pr-opened", "pr-merged", "in-work", "clear"} | PHASES:
        return
    temporary = None
    try:
        directory = event_directory()
        directory.mkdir(parents=True, exist_ok=True)
        identity = f"phase:{number}" if kind in PHASES or kind == "clear" else kind
        if kind == "in-work" and session:
            # The dashboard matches this filename without a session ID in the payload.
            identity = f"in-work:{session}"
        key = hashlib.sha256(f"{repo.lower()}:{identity}".encode()).hexdigest()
        target = directory / f"{key}.json"
        if kind == "clear":
            target.unlink(missing_ok=True)
            return
        note = json.dumps({"v": 1, "repo": repo, "number": number, "kind": kind}) + "\n"
        if (
            kind == "pr-merged"
            and target.is_file()
            and target.read_text(encoding="utf-8") == note
        ):
            return
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=directory, suffix=".tmp", delete=False
        ) as stream:
            temporary = Path(stream.name)
            stream.write(note)
        temporary.replace(target)
    except OSError, UnicodeError:
        pass
    finally:
        if temporary is not None:
            with contextlib.suppress(OSError):
                temporary.unlink(missing_ok=True)


def pull_request(url: str, kind: str) -> None:
    """Publish a note for an observed GitHub pull request URL."""
    match = re.fullmatch(r"https://([\w.-]+/[\w.-]+/[\w.-]+)/pull/([1-9][0-9]*)", url)
    if match:
        notify(match[1], int(match[2]), kind)
