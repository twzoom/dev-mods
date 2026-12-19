"""Preview, launch and independently verify a single interactive coding session."""

import json
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

import models
import session_settings
import workflow_config

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

type Choice = dict[str, str | None]
LIFETIME = 900
START_TIMEOUT = 40  # Below the 60 seconds a calling pane or dashboard waits
# The agent writes its plan in the main checkout and `pr-flow start` makes its worktree. Without this, Claude refuses
# a background session's edits there and has it create a second worktree.
BACKGROUND = json.dumps({"worktree": {"bgIsolation": "none"}})


def choices(
    config: workflow_config.Config, host: str, tier: str | None
) -> list[Choice]:
    """Resolve the recommendation and deliberate overrides through the same host table."""
    user = Path.home() / models.USER
    options = []
    if tier:
        options.append(models.resolve(config, "code", host, user, recommendation=tier))
    for name in ("balanced", "strongest"):
        option = models.resolve(
            workflow_config.Config(), "code", host, user, recommendation=name
        )
        if option not in options:
            options.append(option)
    return options


def command(
    host: str, setting: Choice, prompt: str, session: str, background: str = ""
) -> list[str]:
    """Only an installed executable with explicit, well-formed settings may receive the prompt.

    `background` names a Claude session without a window, which picks its own session ID.
    """
    model = setting["model"] or ""
    effort = setting["effort"] or ""
    if not re.fullmatch(r"[a-zA-Z0-9][\w./:\[\]-]*", model) or not re.fullmatch(
        "[a-z]+", effort
    ):
        msg = "Invalid model or effort. Check your tier settings and try again."
        raise models.ModelError(msg)
    program = shutil.which(host)
    if (
        not program
        or Path(program).suffix.lower() in {".cmd", ".bat"}
        or Path(program).resolve().is_relative_to(Path.cwd())
    ):
        msg = f"Install {host} on PATH outside the checkout and retry."
        raise models.ModelError(msg)
    args = [program, "--model", model]
    if host == "claude":
        args.extend(["--effort", effort])
        args.extend(
            ["--bg", "--name", background, "--settings", BACKGROUND]
            if background
            else ["--session-id", session]
        )
    else:
        args.extend(["-c", f"model_reasoning_effort={json.dumps(effort)}"])
    return [*args, prompt]


def environment() -> dict[str, str]:
    """Drop what ties a new agent to the session this command runs in."""
    return {
        k: v
        for k, v in os.environ.items()
        if not k.startswith(
            (
                "CLAUDE_CODE_",
                "CODEX_THREAD",
                "CODEX_SESSION",
                "CODEX_TOOL",
                "CLAUDE_PROJECT_",
            )
        )
        and k not in {"CLAUDECODE", "CLAUDE_EFFORT", "GH_REPO"}
    }


def interactive(root: Path, args: list[str]) -> None:
    """Open a separate terminal with normal interactive permissions and no inherited thread."""
    env = environment()
    if sys.platform == "win32":
        subprocess.Popen(
            args,
            cwd=root,
            env=env,
            creationflags=subprocess.CREATE_NEW_CONSOLE,
            close_fds=True,
        )
    elif sys.platform == "darwin":
        script = 'on run argv\n tell application "Terminal" to do script (item 1 of argv)\nend run'
        line = f"cd {shlex.quote(str(root))} && exec {shlex.join(args)}"
        subprocess.run(
            ["/usr/bin/osascript", "-e", script, line],
            capture_output=True,
            check=True,
            env=env,
        )
    else:
        msg = (
            "Launch requires Windows or macOS. Open a matching coding session manually."
        )
        raise models.ModelError(msg)


def hidden(root: Path, args: list[str]) -> str:
    """Start a Claude session without a window and return the short ID `claude attach` takes."""
    # A file, not a pipe: the background service may inherit the output and keep a pipe open.
    with tempfile.TemporaryFile() as output:
        try:
            result = subprocess.run(
                args,
                cwd=root,
                env=environment(),
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=subprocess.STDOUT,
                timeout=START_TIMEOUT,
                check=False,
                creationflags=subprocess.CREATE_NO_WINDOW
                if sys.platform == "win32"
                else 0,
            )
        except (OSError, subprocess.SubprocessError) as error:
            msg = "Could not start claude in the background. Check `claude agents` and try again."
            raise models.ModelError(msg) from error
        output.seek(0)
        text = output.read().decode("utf-8", "replace")
    started = re.search(r"^backgrounded\W+([0-9a-f]{8})\b", text, re.MULTILINE)
    if result.returncode or not started:
        lines = text.strip().splitlines()
        reason = lines[-1] if result.returncode and lines else "no session ID"
        msg = f"Claude did not start in the background: {reason}"
        raise models.ModelError(msg)
    return started[1]


def start(
    root: Path,
    preview: Mapping[str, Any],
    setting: Choice,
    args: list[str],
) -> dict[str, Any]:
    """Open a window, or start without one and say which agent it is."""
    host = preview["host"]
    if not preview.get("background"):
        open_window(root, host, args)
        return {}
    if host == "claude":
        return {"session": hidden(root, args)}
    # Only the caller's app-server can hold a Codex thread. It gets exactly what was checked here.
    return {
        "thread": {
            "cwd": str(root),
            "model": setting["model"],
            "effort": setting["effort"],
            "prompt": args[-1],
            "name": agent_name(preview),
        }
    }


def agent_name(preview: Mapping[str, Any]) -> str:
    """Name an agent after its repository and issue."""
    return f"{preview['repo'].rpartition('/')[2]}-{preview['number']}"


def dispatch(
    root: Path,
    preview: Mapping[str, Any],
    action: str,
    index: int,
    *,
    mark_in_progress: Callable[[], str] = lambda: "",
) -> str:
    """Pass a one-time receipt only to the new session. Starting one proves nothing."""
    if action not in {"work", "resume", "plan"} or not 0 <= index < len(
        preview["choices"]
    ):
        msg = "Invalid action or choice. Preview the issue again."
        raise models.ModelError(msg)
    setting = preview["choices"][index]
    extra = preview.get("context", "")
    number = preview["number"]
    host = preview["host"]
    background = preview.get("background")
    session = str(uuid.uuid4()) if host == "claude" and not background else ""
    name = agent_name(preview) if background else ""
    place = f"agent {name}" if background else f"new {host} terminal"
    workflow = preview.get("workflow", "skill")
    if workflow == "off":
        # The repo's own prompt, alone: without py-flow there is no skill or hook.
        if not extra.strip() or extra.lstrip().startswith("-"):
            msg = "The prompt is empty or starts with '-'. Change workPrompt or resumePrompt."
            raise models.ModelError(msg)
        args = command(host, setting, extra, session, name)
        started = start(root, preview, setting, args)
        warning = mark_in_progress() if action != "plan" else ""
        return json.dumps(
            {
                "pending": True,
                "message": f"Check the {place} for #{number}. No model check: py-flow is off.{warning}",
                **started,
            }
        )
    token = secrets.token_hex(24)
    named = workflow == "prompt"
    using = (
        "the workflow its prompt names, given at the end"
        if named
        else "py-flow:issue-plan"
        if action == "plan"
        else "py-flow:issue-work"
    )
    scope = (
        "Write the plan only. Create no worktree and start no work. "
        if action == "plan"
        else "Reuse the existing worktree and approved plan if present. "
    )
    wrapper = (
        "If pr-flow is missing from PATH, use the installed py-flow plugin's "
        "bin/pr-flow.cmd on Windows or bin/pr-flow on macOS by absolute path "
        "as described in PORTABILITY.md, with the same arguments and ticket. "
        if host == "codex"
        else ""
    )
    prompt = (
        f"Verify the checkout matches {preview['repo']} and stop on mismatch. "
        f"{action.capitalize()} GitHub issue #{number} using {using}. "
        f"{wrapper}"
        f"First run pr-flow coding {number} --host {host} --verify --ticket {token}. "
        "Stop on failure. Use that verification for this invocation only. "
        f"{scope}{'Prompt' if named else 'Additional context'}: {extra}"
    )
    if preview["status"] == "changed":
        prompt = (
            f"Verify the checkout matches {preview['repo']} and stop on mismatch. "
            f"Assessment only for GitHub issue #{number}. Use py-flow:issue-work's assessment-only path "
            "to reassess the model label and planner need with the current requirements. "
            "Do not start work. Ask the owner to reopen Work, Resume or Plan for a fresh preview."
        )
        args = command(host, setting, prompt, session, name)
        started = start(root, preview, setting, args)
        return json.dumps({"pending": True, "assessment": True, **started})
    args = command(host, setting, prompt, session, name)
    path = receipt(root, token)
    path.parent.mkdir(parents=True, exist_ok=True)
    data = {
        "key": preview["key"],
        "index": index,
        "host": host,
        "session": session,
        "prompt": session_settings.prompt_hash(prompt),
        "expires": time.time() + LIFETIME,
    }
    with path.open("x", encoding="utf-8") as stream:
        json.dump(data, stream)
    try:
        started = start(root, preview, setting, args)
    except models.ModelError:
        path.unlink(missing_ok=True)
        raise
    warning = mark_in_progress() if action != "plan" else ""
    return json.dumps(
        {
            "pending": True,
            "message": f"Check the {place} for verification of #{number}. No start confirmed here.{warning}",
            **started,
        }
    )


def open_window(root: Path, host: str, args: list[str]) -> None:
    """Report a terminal that will not open as a launch failure."""
    try:
        interactive(root, args)
    except (OSError, subprocess.SubprocessError) as error:
        msg = f"Could not open {host}. Check the terminal installation and try again."
        raise models.ModelError(msg) from error


def receipt(root: Path, token: str) -> Path:
    """Keep single-use handoffs outside installations and worktrees."""
    if not re.fullmatch("[0-9a-f]{48}", token):
        msg = "Invalid launch ticket. Preview again."
        raise models.ModelError(msg)
    return root / ".git" / "py-flow-launches" / token


def claim(root: Path, token: str, key: str) -> tuple[int, str]:
    """Read the confirmed selection. Verification consumes the receipt on success."""
    path = receipt(root, token)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if (
            data["expires"] >= time.time()
            and data["key"] == key
            and (
                not data["session"]
                or data["session"] == os.getenv("CLAUDE_CODE_SESSION_ID")
            )
        ):
            # A background Claude session picks its own ID, so its receipt names only the host. The first session
            # to claim it is bound below, and the prompt's hash must match.
            host = data.get("host") or ("claude" if data["session"] else "codex")
            session = os.getenv(
                "CLAUDE_CODE_SESSION_ID" if host == "claude" else "CODEX_THREAD_ID"
            )
            if session:
                binding = path.with_suffix(".session")
                try:
                    with binding.open("x", encoding="utf-8") as stream:
                        stream.write(session)
                except FileExistsError:
                    if binding.read_text(encoding="utf-8") != session:
                        msg = (
                            "Launch already claimed by another session. Preview again."
                        )
                        raise models.ModelError(msg) from None
                return data["index"], data["prompt"]
    except OSError, ValueError, KeyError, TypeError:
        pass
    msg = "Expired, used or changed launch. Check the latest settings and launch again."
    raise models.ModelError(msg)


def verify(root: Path, preview: Mapping[str, Any], ticket: str | None) -> str:
    """Gate issue-work before any start or implementation, including direct entry."""
    host = preview["host"]
    if not ticket and not preview["ready"]:
        msg = "Resolve the issue tier first or choose a one-time override from Work or Resume."
        raise models.ModelError(msg)
    index, expected = claim(root, ticket, preview["key"]) if ticket else (0, None)
    # Reading the settings consumes the hook's record, so look for it first.
    unrecorded = host == "claude" and session_settings.unrecorded()
    model, effort = session_settings.actual(host, root, expected)
    chosen = preview["choices"][index]
    if not (
        effort
        and effort == chosen["effort"]
        and session_settings.matches(host, chosen["model"], model)
    ):
        msg = (
            f"Expected {chosen['model']} / {chosen['effort']}, observed {model or 'unknown'} / {effort or 'unknown'}. "
            f"Open Work or Resume again in {host} with session recording enabled and allow access to this turn's settings."
        )
        if unrecorded:
            msg = (
                f"Expected {chosen['model']} / {chosen['effort']}, but the py-flow hook did not run: no session record. "
                "The py-flow plugin is likely off for this repository (check enabledPlugins in .claude/settings.local.json). "
                "Enable it and open Work or Resume again."
            )
        raise models.ModelError(msg)
    if ticket:
        try:
            receipt(root, ticket).unlink()
            receipt(root, ticket).with_suffix(".session").unlink(missing_ok=True)
        except OSError as error:
            msg = "Launch already used or unavailable. Preview again."
            raise models.ModelError(msg) from error
    return json.dumps(
        {
            "verified": True,
            "model": model,
            "effort": effort,
            "number": preview["number"],
        }
    )
