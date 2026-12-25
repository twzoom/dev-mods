"""The coding tier an issue's model label recommends, and local plan hints."""

import hashlib
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import github_repo
import models
import repo_init
import workflow_config
import workflow_paths

if TYPE_CHECKING:
    from pathlib import Path

type Row = dict[str, Any]
LEGACY = {
    "model:workhorse": "balanced",
    "model:balanced+plan": "balanced",
    "model:frontier": "strongest",
}
CURRENT = tuple(repo_init.MODEL_LABELS)


def digest(data: object) -> str:
    """Produce a stable token without retaining private issue text."""
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def pages(remote: github_repo.Remote, path: str) -> list[Row]:
    """Read every page or reject incomplete data."""
    sep = "&" if "?" in path else "?"
    data = json.loads(
        github_repo.output(
            remote.api(f"{path}{sep}per_page=100", "--paginate", "--slurp")
        )
    )
    if (
        not isinstance(data, list)
        or not data
        or not all(isinstance(page, list) for page in data)
    ):
        msg = "Incomplete GitHub listing. Retry."
        raise models.ModelError(msg)
    return [row for page in data for row in page]


def open_numbers(remote: github_repo.Remote) -> list[int]:
    """Freeze the list before edits can move issues between pages."""
    return [
        i["number"]
        for i in pages(remote, "issues?state=open&sort=created&direction=asc")
        if "pull_request" not in i
    ]


def relevant(names: list[str]) -> list[str]:
    """Ignore unrelated labels, including labels owned by other integrations."""
    return sorted(
        n.lower() for n in names if n.lower() in CURRENT or n.lower() in LEGACY
    )


@dataclass
class Issue:
    """An open issue and its model labels."""

    number: int
    labels: list[str]

    @property
    def label(self) -> str:
        """Return an unambiguous tier only."""
        return self.labels[0] if len(self.labels) == 1 else ""

    @property
    def tier(self) -> str:
        """Return the tier to start with: any single label counts, and without one the default."""
        name = LEGACY.get(self.label) or self.label.removeprefix("model:")
        return name or "balanced"

    def status(self) -> str:
        """Say whether the issue has exactly one current model label."""
        if len(self.labels) > 1:
            return "conflict"
        if not self.label:
            return "missing"
        return "legacy" if self.label in LEGACY else "ready"


def read(remote: github_repo.Remote, number: int) -> Issue:
    """Read from the pinned origin, never from GH_REPO."""
    raw = json.loads(github_repo.output(remote.api(f"issues/{number}")))
    if (
        raw.get("number") != number
        or raw.get("state") != "open"
        or "pull_request" in raw
    ):
        msg = f"Expected open issue #{number}. Refresh the pane."
        raise models.ModelError(msg)
    return Issue(number, relevant([item["name"] for item in raw["labels"]]))


def plan_state(root: Path, number: int) -> str:
    """Report whether the existing plan or worktree takes precedence on resume."""
    paths = workflow_paths.paths(root, number)
    if paths["worktree"].is_dir():
        return "resume"
    return "planned" if paths["plan"].is_file() else ""


def rows(root: Path, remote: github_repo.Remote, numbers: str) -> Row:
    """Batch the optional local row hints. Launch always rechecks the individual issue."""
    wanted = {int(n) for n in numbers.split(",") if n}
    configured = workflow_config.load(root).models.get("code")
    result: Row = {
        str(n): {
            "plan": plan_state(root, n),
            "tier": configured.tier if configured else None,
        }
        for n in wanted
    }
    return {"repo": f"{remote.owner}/{remote.name}", "issues": result}
