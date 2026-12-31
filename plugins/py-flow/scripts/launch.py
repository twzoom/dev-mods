"""Preview and launch a single interactive coding session."""

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING, Any

import models
import workflow_config

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

type Choice = dict[str, str | None]
START_TIMEOUT = 40  # Below the 60 seconds a calling pane or dashboard waits
# The agent writes its plan in the main checkout and `pr-flow start` makes its worktree. Without this, Claude refuses
# a background session's edits there and has it create a second worktree.
BACKGROUND = json.dumps({"worktree": {"bgIsolation": "none"}})
TITLE = 60  # Characters of the prompt in a session's name
UNTITLED = (
    "New session"  # The dashboard offers a first message to a session of this name
)

# What the owner would otherwise add to the prompt of every session without an issue
STANDING = """\
Standing instructions from the owner for this session. What the owner's messages say goes first, such as to work an \
existing issue, or not to start one yet.

- When a message asks for a change, such as a bug, a feature, feedback or a chore, create an issue for it with the \
py-flow:issue-creation skill, then start work on that issue in this session with the py-flow:issue-work skill. This is \
the owner's go-ahead for both: never ask for another one.
- A message that asks to create, make, file or report an issue, such as "make a bug issue for this", asks for the \
change too: start work on it as above. Asking for an issue is by itself no request to leave it for later; that takes \
explicit words, such as "don't start it", "file it for later" or "only create the issue".
- When it becomes several issues, create all of them, then start only the first one and name the ones that are left.
- Open questions that those skills leave to the owner, about any of these issues: ask them all in one round before work \
starts. Without any, ask nothing.
- A message that only asks something gets an answer and no issue.
- Once work on an issue has started, later messages are about that work unless they say otherwise. When one asks for \
another issue, create it, name it as left and go on with the work.
- When those skills are not available, ignore these instructions."""


def choices(config: workflow_config.Config, host: str, tier: str) -> list[Choice]:
    """Resolve the recommendation and deliberate overrides through the same host table."""
    user = Path.home() / models.USER
    options = [models.resolve(config, "code", host, user, recommendation=tier)]
    for name in ("balanced", "strongest"):
        option = models.resolve(
            workflow_config.Config(), "code", host, user, recommendation=name
        )
        if option not in options:
            options.append(option)
    return options


def executable(host: str) -> str:
    """Find the host's real program. A wrapper script would interpret the prompt, and one in the checkout is not trusted."""
    program = shutil.which(host)
    if (
        not program
        or Path(program).suffix.lower() in {".cmd", ".bat"}
        or Path(program).resolve().is_relative_to(Path.cwd())
    ):
        msg = f"Install {host} on PATH outside the checkout and retry."
        raise models.ModelError(msg)
    return program


def well_formed(model: str, effort: str) -> bool:
    """Whether both can go on a command line; an empty one never fits."""
    return bool(
        re.fullmatch(r"[a-zA-Z0-9][\w./:\[\]-]*", model)
        and re.fullmatch("[a-z]+", effort)
    )


def command(host: str, setting: Choice, prompt: str, background: str = "") -> list[str]:
    """Only an installed executable with explicit, well-formed settings may receive the prompt.

    `background` names a Claude session without a window.
    """
    model = setting["model"] or ""
    effort = setting["effort"] or ""
    if not well_formed(model, effort):
        msg = "Invalid model or effort. Check your tier settings and try again."
        raise models.ModelError(msg)
    args = [executable(host), "--model", model]
    if host == "claude":
        args.extend(["--effort", effort])
        if background:
            args.extend(["--bg", "--name", background, "--settings", BACKGROUND])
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


def session_name(repo: str, prompt: str, context: str = "") -> str:
    """Name a session after its repository and the start of its prompt.

    The dashboard tells it from an issue's agent, `<repo>-<issue>`, by the colon.
    """
    lines = (
        " ".join("".join(c if c.isprintable() else " " for c in line).split())
        for line in prompt.splitlines()
    )
    title = next(filter(None, lines), "Shared files" if context.strip() else UNTITLED)
    if title == UNTITLED and prompt.strip():
        title += "…"
    if len(title) > TITLE:
        title = title[: TITLE - 1].rstrip() + "…"
    return f"{repo}: {title}"


def session(
    root: Path,
    repo: str,
    host: str,
    prompt: str,
    context: str,
    **choice: str,
) -> str:
    """Start a session without an issue or a window. `choice` is a `model` and an `effort`; empty leaves it to the host.

    The prompt stays as it is. `context`, such as where shared files are, follows it. Without both the session waits
    for its first message. The standing instructions go beside the prompt, so no title or transcript shows them.
    """
    # Only what was given is checked, so valid values stand in for the rest.
    chosen = {key: value for key, value in choice.items() if value}
    if not well_formed(**{"model": "x", "effort": "x", **chosen}):
        msg = "Invalid model or effort."
        raise models.ModelError(msg)
    program = executable(host)
    name = session_name(repo, prompt, context)
    text = "\n\n".join(part for part in (prompt, context) if part.strip())
    if host == "claude":
        args = [program, "--bg", "--name", name, "--settings", BACKGROUND]
        args.extend(["--append-system-prompt", STANDING])
        for key, value in chosen.items():
            args.extend([f"--{key}", value])
        # Behind `--` a prompt that starts with a dash is no option.
        started: dict[str, Any] = {
            "session": hidden(root, [*args, "--", text] if text else args)
        }
    else:
        # Only the caller's app-server can hold a Codex thread.
        thread = {"cwd": str(root), "prompt": text, "name": name, **chosen}
        started = {"thread": {**thread, "instructions": STANDING}}
    return json.dumps({"pending": True, **started})


def dispatch(
    root: Path,
    preview: Mapping[str, Any],
    action: str,
    index: int,
    *,
    mark_in_progress: Callable[[], str] = lambda: "",
) -> str:
    """Start a session with the chosen model and effort. Starting one proves nothing."""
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
    name = agent_name(preview) if background else ""
    place = f"agent {name}" if background else f"new {host} terminal"
    workflow = preview.get("workflow", "skill")
    if workflow == "off":
        # The repo's own prompt, alone: without py-flow there is no skill or hook.
        if not extra.strip() or extra.lstrip().startswith("-"):
            msg = "The prompt is empty or starts with '-'. Change workPrompt or resumePrompt."
            raise models.ModelError(msg)
        prompt = extra
    else:
        prompt = instructions(preview, action, extra)
    args = command(host, setting, prompt, name)
    started = start(root, preview, setting, args)
    warning = mark_in_progress() if action != "plan" else ""
    return json.dumps(
        {
            "pending": True,
            "message": f"Check the {place} for #{number}. No start confirmed here.{warning}",
            **started,
        }
    )


def instructions(preview: Mapping[str, Any], action: str, extra: str) -> str:
    """Name the issue and the workflow in the first prompt."""
    named = preview.get("workflow") == "prompt"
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
        else "Reuse the existing worktree and plan if present. "
    )
    wrapper = (
        "If pr-flow is missing from PATH, use the installed py-flow plugin's "
        "bin/pr-flow.cmd on Windows or bin/pr-flow on macOS by absolute path "
        "as described in PORTABILITY.md, with the same arguments. "
        if preview["host"] == "codex"
        else ""
    )
    return (
        f"{action.capitalize()} GitHub issue #{preview['number']} of {preview['repo']} using {using}. "
        f"{wrapper}{scope}{'Prompt' if named else 'Additional context'}: {extra}"
    )


def open_window(root: Path, host: str, args: list[str]) -> None:
    """Report a terminal that will not open as a launch failure."""
    try:
        interactive(root, args)
    except (OSError, subprocess.SubprocessError) as error:
        msg = f"Could not open {host}. Check the terminal installation and try again."
        raise models.ModelError(msg) from error
