"""Preview, launch and independently verify a single interactive coding session."""

import json
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

import models
import session_settings
import workflow_config

if TYPE_CHECKING:
    from collections.abc import Mapping

type Choice = dict[str, str | None]
LIFETIME = 900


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


def command(host: str, setting: Choice, prompt: str, session: str) -> list[str]:
    """Only an installed executable with explicit, well-formed settings may receive the prompt."""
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
        args.extend(["--effort", effort, "--session-id", session])
    else:
        args.extend(["-c", f"model_reasoning_effort={json.dumps(effort)}"])
    return [*args, prompt]


def interactive(root: Path, args: list[str]) -> None:
    """Open a separate terminal with normal interactive permissions and no inherited thread."""
    env = {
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


def dispatch(
    root: Path, preview: Mapping[str, Any], action: str, index: int, extra: str
) -> str:
    """Pass a one-time receipt only to the new interactive session. Opening a window proves nothing."""
    if action not in {"work", "resume"} or not 0 <= index < len(preview["choices"]):
        msg = "Invalid action or choice. Preview the issue again."
        raise models.ModelError(msg)
    setting = preview["choices"][index]
    number = preview["number"]
    host = preview["host"]
    session = str(uuid.uuid4()) if host == "claude" else ""
    workflow = preview.get("workflow", "skill")
    if workflow == "off":
        # The repo's own prompt, alone: without py-flow there is no skill or hook.
        if not extra.strip() or extra.lstrip().startswith("-"):
            msg = "The prompt is empty or starts with '-'. Change workPrompt or resumePrompt."
            raise models.ModelError(msg)
        open_window(root, host, command(host, setting, extra, session))
        return json.dumps(
            {
                "pending": True,
                "message": f"Check the new {host} terminal for #{number}. No model check: py-flow is off.",
            }
        )
    token = secrets.token_hex(24)
    named = workflow == "prompt"
    using = (
        "the workflow its prompt names, given at the end"
        if named
        else "py-flow:issue-work"
    )
    prompt = (
        f"Verify the checkout matches {preview['repo']} and stop on mismatch. "
        f"{action.capitalize()} GitHub issue #{number} using {using}. "
        f"First run pr-flow coding {number} --host {host} --verify --ticket {token}. "
        "Stop on failure. Use that verification for this invocation only. "
        "Reuse the existing worktree and approved plan if present. "
        f"{'Prompt' if named else 'Additional context'}: {extra}"
    )
    if preview["status"] == "changed":
        prompt = (
            f"Verify the checkout matches {preview['repo']} and stop on mismatch. "
            f"Assessment only for GitHub issue #{number}. Use py-flow:issue-work's assessment-only path "
            "to reassess the model label and planner need with the current requirements. "
            "Do not start work. Ask the owner to reopen Work or Resume for a fresh preview."
        )
        interactive(root, command(host, setting, prompt, session))
        return json.dumps({"pending": True, "assessment": True})
    args = command(host, setting, prompt, session)
    path = receipt(root, token)
    path.parent.mkdir(parents=True, exist_ok=True)
    data = {
        "key": preview["key"],
        "index": index,
        "session": session,
        "prompt": session_settings.prompt_hash(prompt),
        "expires": time.time() + LIFETIME,
    }
    with path.open("x", encoding="utf-8") as stream:
        json.dump(data, stream)
    try:
        open_window(root, host, args)
    except models.ModelError:
        path.unlink(missing_ok=True)
        raise
    return json.dumps(
        {
            "pending": True,
            "message": f"Check the new {host} terminal for verification of #{number}. No start confirmed here.",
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
            session = os.getenv(
                "CLAUDE_CODE_SESSION_ID" if data["session"] else "CODEX_THREAD_ID"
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
    unrecorded = host == "claude" and not session_settings.recorded()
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
