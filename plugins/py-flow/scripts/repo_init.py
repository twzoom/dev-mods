"""`pr-flow init`: prepare a repository for the issue workflow (stdlib only).

It adds only what is missing, so running it again changes nothing: the merge labels, the `.gitignore` entries of the
local workflow files and a starter `workflow.toml` (`workflow.starter.toml` beside this file). It forgets the
cached answer about issue statuses, and names the command adding pytest-xdist when the project lacks it; it never
edits dependencies.
"""

import json
import re
import subprocess
import tomllib
from pathlib import Path
from typing import Any

import github_repo
import upgrade
import workflow_paths

STARTER = Path(__file__).resolve().with_name("workflow.starter.toml")
MODEL_LABELS = {
    "model:balanced": ("1d76db", "Routine implementation with in-session planning"),
    "model:balanced+plan": ("006b75", "Routine implementation after separate planning"),
    "model:strongest": (
        "8250df",
        "Implementation requires sustained reasoning or difficult debugging",
    ),
}
LABELS = {
    "merge:auto": ("0e8a16", "Squash-merged once CI passes"),
    "merge:manual": ("d93f0b", "The owner reviews and merges"),
    **MODEL_LABELS,
}
IGNORED = tuple(
    f"{base}/{folder}/"
    for base in workflow_paths.BASES
    for folder in workflow_paths.LOCAL
)
IGNORE_HEADING = "# Issue workflow (local only)"
XDIST = re.compile(r"pytest[-_.]xdist(?![\w.-])", re.IGNORECASE)
XDIST_HINT = (
    "pytest-xdist is missing, the full suite needs it: uv add --dev pytest-xdist"
)


class InitError(Exception):
    """A step failed; the message says which and why."""


def _gh(root: Path, *args: str) -> str:
    try:
        result = subprocess.run(
            ["gh", *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            cwd=root,
            check=False,
        )
    except OSError as error:
        message = f"gh: {' '.join(str(error).split())}"
        raise InitError(message) from error
    if result.returncode != 0:
        lines = (result.stderr or result.stdout).strip().splitlines()
        message = f"gh {args[0]} {args[1]}: {lines[-1] if lines else result.returncode}"
        raise InitError(message)
    return result.stdout


def add_labels(root: Path, *, models_only: bool = False) -> list[str]:
    """Create missing workflow labels without changing existing definitions."""
    labels = MODEL_LABELS if models_only else LABELS
    repo = github_repo.origin(root).slug
    out = _gh(
        root, "label", "list", "--json", "name", "--limit", "10000", "--repo", repo
    )
    try:
        found = {item["name"].lower() for item in json.loads(out or "[]")}
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        message = "gh label list: unreadable answer"
        raise InitError(message) from error
    changes = []
    for name, (color, description) in labels.items():
        if name in found:
            continue
        _gh(
            root,
            "label",
            "create",
            name,
            "--color",
            color,
            "--description",
            description,
            "--repo",
            repo,
        )
        changes.append(f"created the label {name}")
    return changes


def add_ignores(root: Path) -> list[str]:
    """Add the missing entries of the local workflow folders to `.gitignore`."""
    path = root / ".gitignore"
    data = path.read_bytes() if path.exists() else b""
    lines = data.decode("utf-8", errors="surrogateescape").splitlines()
    present = {line.strip().strip("/") for line in lines}
    missing = [entry for entry in IGNORED if entry.strip("/") not in present]
    if not missing:
        return []
    newline = b"\r\n" if b"\r\n" in data else b"\n"
    block = newline.join(x.encode() for x in (IGNORE_HEADING, *missing)) + newline
    if data:
        separator = newline if data.endswith(b"\n") else newline * 2
        block = data + separator + block
    path.write_bytes(block)
    return [f"added to .gitignore: {', '.join(missing)}"]


def add_config(root: Path) -> list[str]:
    """Write the starter `workflow.toml` when there is none."""
    path = workflow_paths.locate(root, "workflow.toml")
    if path.exists():
        return []
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(STARTER.read_bytes())
    return [f"wrote a starter {path.relative_to(root).as_posix()}"]


def check_instructions(root: Path) -> None:
    """Refuse linked instruction files before init writes anything."""
    for name in ("AGENTS.md", "CLAUDE.md"):
        path = root / name
        if not path.exists(follow_symlinks=False):
            continue
        if path.is_symlink() or not path.is_file() or path.stat().st_nlink > 1:
            message = (
                f"cannot initialize linked or non-regular instruction file: {name}"
            )
            raise InitError(message)


def add_instructions(root: Path) -> list[str]:
    """Seed shared rules and append the import once. Leave prose migration to the skill."""
    changes = []
    shared = root / "AGENTS.md"
    claude = root / "CLAUDE.md"
    templates = STARTER.parent.parent / "templates"
    if not shared.exists():
        shared.write_bytes((templates / "AGENTS.template.md").read_bytes())
        changes.append("created AGENTS.md")
    data = claude.read_bytes() if claude.exists() else b""
    lines = data.removeprefix(b"\xef\xbb\xbf").splitlines()
    if not any(line.strip() in {b"@AGENTS.md", b"@./AGENTS.md"} for line in lines):
        newline = b"\r\n" if b"\r\n" in data else b"\n"
        separator = newline if data and not data.endswith(b"\n") else b""
        with claude.open("ab") as stream:
            stream.write(separator + b"@AGENTS.md" + newline)
        changes.append("linked CLAUDE.md to AGENTS.md")
    return changes


def _requirements(data: dict[str, Any]) -> list[object]:
    """Return the requirement strings of a parsed `pyproject.toml`."""
    project = data.get("project", {})
    groups = [
        project.get("dependencies", []),
        *project.get("optional-dependencies", {}).values(),
        *data.get("dependency-groups", {}).values(),
        data.get("tool", {}).get("uv", {}).get("dev-dependencies", []),
    ]
    return [item for group in groups for item in group]


def has_xdist(root: Path) -> bool:
    """Return whether the project's `pyproject.toml` requires pytest-xdist."""
    try:
        data = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
        requirements = _requirements(data)
    except OSError, UnicodeError, tomllib.TOMLDecodeError, AttributeError, TypeError:
        return False
    return any(isinstance(x, str) and XDIST.match(x.strip()) for x in requirements)


def init(root: Path) -> str:
    """Prepare the repository; return one line per change, then any hint."""
    try:
        check_instructions(root)
        # Labels first: when GitHub can't be reached, no file has changed yet.
        changes = add_labels(root)
        changes += add_ignores(root)
        changes += add_config(root)
        changes += add_instructions(root)
        if github_repo.forget(root):
            changes.append("forgot whether the repository has issue statuses")
    except OSError as error:
        message = f"{error.filename or root}: {error.strerror or error}"
        raise InitError(message) from error
    except github_repo.RepoError as error:
        raise InitError(str(error)) from error
    lines = [f"init: {change}" for change in changes] or ["init: nothing to change"]
    if not has_xdist(root):
        lines.append(f"init: {XDIST_HINT}")
    return "\n".join(lines)


OFFERS = (
    "Optional, only with separate owner approval for each:\n"
    "Restore Claude's project directory after commands: pr-flow preferences --restore-directory\n"
    "Automatically delete head branches after merge on origin: pr-flow preferences --delete-heads"
)


def preferences(root: Path, *, restore_directory: bool, delete_heads: bool) -> str:
    """Apply only the options explicitly requested by the owner."""
    changes = []
    if restore_directory:
        path = root / ".claude/settings.local.json"
        data = upgrade.read(root, path)
        try:
            settings = json.loads(data if data is not None else b"{}")
        except ValueError as error:
            raise workflow_paths.ConflictError(str(error)) from error
        if not isinstance(settings, dict) or not isinstance(
            settings.setdefault("env", {}), dict
        ):
            message = f"expected settings and env objects in {path}"
            raise workflow_paths.ConflictError(message)
        key = "CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR"
        if settings["env"].get(key) != "1":
            settings["env"][key] = "1"
            content = (
                json.dumps(settings, indent=2, ensure_ascii=False) + "\n"
            ).encode()
            upgrade.write(root, {path: content}, {path: data})
        changes.append(f"{key}=1 in {path}")
    if delete_heads:
        try:
            remote = github_repo.origin(root)
            _gh(root, "repo", "edit", remote.slug, "--delete-branch-on-merge")
        except (github_repo.RepoError, InitError) as error:
            raise workflow_paths.ConflictError(str(error)) from error
        changes.append(f"Automatically delete head branches enabled for {remote.slug}")
    return "\n".join(changes) or OFFERS
