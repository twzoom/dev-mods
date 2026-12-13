"""Locate py-flow files independently of the host running the workflow."""

import re
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from pathlib import Path

BASES = (".agents", ".claude")
LOCAL = ("worktrees", "plans", "mockups", "apps")


class ConflictError(Exception):
    """Two locations claim the same workflow item."""


def existing(root: Path, name: str) -> Path | None:
    """Find one relative item, refusing ambiguous state even for equal copies."""
    paths = [root / base / name for base in BASES]
    found = [path for path in paths if path.exists(follow_symlinks=False)]
    if len(found) > 1:
        message = f"resolve duplicate workflow state: {found[0]} and {found[1]}"
        raise ConflictError(message)
    return next(iter(found), None)


def default(root: Path) -> Path:
    """Use the project's settings location, then rules, then the shared layout."""
    config = existing(root, "workflow.toml")
    rules = existing(root, "workflow.md")
    return (config or rules or root / ".agents/workflow.toml").parent


def locate(root: Path, name: str) -> Path:
    """Keep an existing item wherever it lives."""
    return existing(root, name) or default(root) / name


def plans(root: Path, number: int) -> list[Path]:
    """Resolve each plan and review separately, including numbered revisions."""
    names = {f"plans/{number}.md"}
    for base in BASES:
        names.update(
            f"plans/{path.name}"
            for path in (root / base / "plans").glob(f"{number}-*.md")
        )
    return [locate(root, name) for name in sorted(names)]


def worktree(root: Path, number: int) -> Path:
    """Account for a Windows removal interrupted during the rename probe."""
    name = f"worktrees/{number}"
    path = existing(root, name)
    leftover = existing(root, name + ".removing")
    if leftover and path:
        message = f"resolve worktree conflict: {path} and {leftover}"
        raise ConflictError(message)
    if leftover:
        return leftover.with_suffix("")
    return path or default(root) / name


def paths(root: Path, number: int | None = None) -> dict[str, Path]:
    """Resolve project and optional issue paths before any mutations."""
    base = default(root)
    result = {
        "config": locate(root, "workflow.toml"),
        "rules": locate(root, "workflow.md"),
    }
    if number is not None:
        plans(root, number)
        result.update(
            worktree=worktree(root, number),
            plan=locate(root, f"plans/{number}.md"),
            review=locate(root, f"plans/{number}-review.md"),
            plan_review=locate(root, f"plans/{number}-plan-review.md"),
            mockup=locate(root, f"mockups/{number}-mockups.html"),
            app=locate(root, f"apps/{number}.json"),
        )
    return {"base": base, **result}


ARTIFACTS = {
    "worktrees": r"\d+",
    "plans": r"(?:\d+(?:-[\w-]+)?\.md|sweep-state\.txt)",
    "mockups": r"\d+-mockups\.html",
    "apps": r"\d+\.json",
}


def check_directory(path: Path) -> None:
    """Do not migrate through links or non-directories."""
    if path.is_symlink() or path.is_junction() or (path.exists() and not path.is_dir()):
        message = f"expected a regular directory: {path}"
        raise ConflictError(message)


def migration(root: Path, trees: set[Path]) -> list[tuple[Path, Path]]:
    """Check every destination before moving anything."""
    legacy = root / ".claude"
    shared = root / ".agents"
    for base in (legacy, shared):
        check_directory(base)
        for folder in LOCAL:
            check_directory(base / folder)
    sources = [
        legacy / name
        for name in ("workflow.toml", "workflow.md")
        if (legacy / name).exists(follow_symlinks=False)
    ]
    for folder, pattern in ARTIFACTS.items():
        for item in (legacy / folder).glob("*"):
            if not re.fullmatch(pattern, item.name):
                continue
            if folder == "worktrees":
                worktree(root, int(item.name))
                if item.resolve() not in trees:
                    continue
            sources.append(item)
    return [
        checked_move(source, shared / source.relative_to(legacy), trees)
        for source in sources
    ]


def checked_move(source: Path, target: Path, trees: set[Path]) -> tuple[Path, Path]:
    """Refuse collisions and unexpected source types."""
    if target.exists(follow_symlinks=False):
        message = f"resolve duplicate workflow state: {source} and {target}"
        raise ConflictError(message)
    if (
        source.is_symlink()
        or source.is_junction()
        or (source.resolve() not in trees and not source.is_file())
    ):
        message = f"unexpected workflow item: {source}"
        raise ConflictError(message)
    return source, target
