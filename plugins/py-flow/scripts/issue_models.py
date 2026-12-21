"""Issue recommendations, requirement changes and guarded, targeted label updates."""

import hashlib
import json
import re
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
type Event = tuple[int, str, str, str]
LEGACY = {"model:workhorse": "balanced", "model:frontier": "strongest"}
CURRENT = tuple(repo_init.MODEL_LABELS)
TRUSTED = {"OWNER", "MEMBER", "COLLABORATOR"}


def digest(data: object) -> str:
    """Produce a stable token without retaining private issue text."""
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def requirements(issue: Row, comments: list[Row]) -> str:
    """Ignore discussion, progress ticks, formatting whitespace and metadata."""
    parts = [issue["title"], issue.get("body") or ""]
    parts.extend(
        c["body"]
        for c in comments
        if c.get("author_association") in TRUSTED
        and re.match(r"^#{0,6}\s*Owner decisions\b", c.get("body") or "", re.IGNORECASE)
    )
    return digest(
        [
            " ".join(re.sub(r"(?m)^(\s*[-*] )\[[xX ]\]", r"\1", part).split())
            for part in parts
        ]
    )


def pages(remote: github_repo.Remote, path: str) -> list[Row]:
    """Read every page or reject incomplete data before changing anything."""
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
        msg = "Incomplete GitHub listing. Retry before editing labels."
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
    """An issue snapshot with the complete model-label event history."""

    number: int
    labels: list[str]
    events: list[Event]
    fingerprint: str
    record: Row
    broken: str = ""
    """Why the managed comment can't be read. It holds up an assessment, never a start."""

    @property
    def event(self) -> int:
        """Detect manual edits even when the original tier was restored."""
        return self.events[-1][0] if self.events else 0

    @property
    def token(self) -> str:
        """Bind an assessment to its input."""
        return digest(
            (self.number, self.labels, self.event, self.fingerprint, self.record)
        )

    @property
    def manual(self) -> bool:
        """Existing choices of unknown origin are protected."""
        if (
            self.record.get("event") != self.event
            or self.record.get("label") != self.label
        ):
            return bool(self.labels or self.events)
        return not self.record.get("auto")

    @property
    def label(self) -> str:
        """Return an unambiguous tier only."""
        return self.labels[0] if len(self.labels) == 1 else ""

    @property
    def tier(self) -> str:
        """Return the tier to start with: any single label counts, and without one the default."""
        name = LEGACY.get(self.label) or self.label.removeprefix("model:")
        return name.removesuffix("+plan") or "balanced"

    def status(self) -> str:
        """Report when a semantic review or a manual resolution is needed."""
        if self.record.get("pending"):
            return "interrupted"
        if len(self.labels) > 1:
            return "conflict"
        if not self.label:
            return "removed" if self.events else "missing"
        if self.label in LEGACY:
            return "legacy"
        if self.record and self.record.get("digest") != self.fingerprint:
            return "changed"
        return "ready"

    def planner(self) -> bool | None:
        """Report planning separately from the coding tier."""
        if (
            self.record
            and self.record.get("digest") == self.fingerprint
            and self.record.get("event") == self.event
        ):
            return self.record.get("planner")
        if self.label in CURRENT[:2]:
            return self.label.endswith("+plan")
        return None

    def target(self, tier: str, *, planner: bool) -> str:
        """Migrate legacy choices conservatively and never overwrite a manual tier."""
        if self.status() in {"conflict", "removed"}:
            msg = "Select exactly one current model label on GitHub and retry."
            raise models.ModelError(msg)
        if self.manual:
            if self.label in CURRENT:
                return self.label
            tier = LEGACY[self.label]
        return "model:" + tier + ("+plan" if tier == "balanced" and planner else "")


def read(remote: github_repo.Remote, number: int) -> Issue:
    """Read from the pinned origin, never from GH_REPO."""
    base = f"issues/{number}"
    raw = json.loads(github_repo.output(remote.api(base)))
    if (
        raw.get("number") != number
        or raw.get("state") != "open"
        or "pull_request" in raw
    ):
        msg = f"Expected open issue #{number}. Refresh the pane."
        raise models.ModelError(msg)
    labels = relevant([item["name"] for item in raw["labels"]])
    comments = pages(remote, base + "/comments") if raw.get("comments") else []
    events = [
        (e["id"], e["event"], e["label"]["name"].lower(), e["actor"]["login"])
        for e in pages(remote, base + "/events")
        if e["event"] in {"labeled", "unlabeled"} and relevant([e["label"]["name"]])
    ]
    record: Row = {}
    broken = ""
    try:
        record = history(comments)
    except models.ModelError as error:
        broken = str(error)
    except ValueError:
        broken = "Invalid managed model comment. Inspect the issue before retrying."
    return Issue(number, labels, events, requirements(raw, comments), record, broken)


def plan_state(root: Path, number: int) -> str:
    """Report whether the existing plan or worktree takes precedence on resume."""
    paths = workflow_paths.paths(root, number)
    if paths["worktree"].is_dir():
        return "resume"
    if paths["plan"].is_file() and paths["plan"].read_text(encoding="utf-8").startswith(
        "Status: approved at "
    ):
        return "approved"
    return ""


def assess(
    remote: github_repo.Remote,
    issue: Issue,
    decision: Row,
) -> str:
    """Apply the skill's assessment with a stale-read check and no whole-label replacement."""
    if issue.broken:
        raise models.ModelError(issue.broken)
    if issue.record.get("pending"):
        return finish(remote, issue)
    tier = decision["assess"]
    planner = decision["planner"] == "yes"
    created = decision["created"]
    target = issue.target(tier, planner=planner)
    actor = github_repo.output(
        ["gh", "api", "--hostname", remote.host, "user", "--jq", ".login"]
    ).strip()
    auto = not issue.manual
    if created:
        if (
            issue.record
            or issue.labels != [target]
            or len(issue.events) != 1
            or issue.events[0][1:] != ("labeled", target, actor)
        ):
            msg = "Cannot confirm the original creation label. Keep the current choice and recheck."
            raise models.ModelError(msg)
        auto = True
    record = {
        "label": target,
        "event": issue.event,
        "digest": issue.fingerprint,
        "planner": planner,
        "auto": auto,
    }
    if record == {k: v for k, v in issue.record.items() if k != "id"}:
        return "unchanged"
    fresh = read(remote, issue.number)
    if fresh.token != issue.token:
        msg = "Issue changed. Read the latest recommendation before trying again."
        raise models.ModelError(msg)
    if issue.label != target:
        record["pending"] = {"from": issue.label, "actor": actor}
        save(remote, fresh, record)
        pending = read(remote, issue.number)
        if pending.record != {**record, "id": pending.record.get("id")}:
            msg = "Assignment record changed. Inspect the issue before retrying."
            raise models.ModelError(msg)
        return finish(remote, pending)
    save(remote, fresh, record)
    return target


def finish(remote: github_repo.Remote, issue: Issue) -> str:
    """Resume an interrupted update only at a verified prefix of the intended events."""
    record = issue.record.copy()
    pending = record.pop("pending")
    target = record["label"]
    old, actor = pending["from"], pending["actor"]
    if old not in ("", *LEGACY, *CURRENT) or old == target:
        msg = "Invalid pending label change. Check the managed comment."
        raise models.ModelError(msg)
    baseline = record["event"]
    start = (
        next((i + 1 for i, e in enumerate(issue.events) if e[0] == baseline), -1)
        if baseline
        else 0
    )
    events = [e[1:] for e in issue.events[start:]]
    intended = [("labeled", target, actor)]
    if old:
        intended.append(("unlabeled", old, actor))
    labels = ([old] if old and events != intended else []) + (
        [target] if events else []
    )
    if (
        start < 0
        or events != intended[: len(events)]
        or sorted(labels) != issue.labels
        or issue.fingerprint != record["digest"]
    ):
        msg = "Interrupted change with newer edits. Select one label on GitHub and remove the pending py-flow comment before reassessing."
        raise models.ModelError(msg)
    base = f"issues/{issue.number}/labels"
    if not events:
        github_repo.output(remote.api(base, "-X", "POST", "-f", f"labels[]={target}"))
        issue = checked(remote, issue, intended[0], sorted([*issue.labels, target]))
    if old and old in issue.labels:
        github_repo.output(remote.api(f"{base}/{old}", "-X", "DELETE"))
        issue = checked(remote, issue, intended[1], [target])
    record.pop("id")
    record["event"] = issue.event
    save(remote, issue, record)
    return target


def checked(
    remote: github_repo.Remote,
    before: Issue,
    event: tuple[str, str, str],
    labels: list[str],
) -> Issue:
    """Never adopt an intervening edit as automatic."""
    after = read(remote, before.number)
    if (
        after.labels != labels
        or before.fingerprint != after.fingerprint
        or before.record != after.record
        or not after.events
        or after.events[:-1] != before.events
        or after.events[-1][1:] != event
    ):
        msg = "Concurrent or incomplete edit. Check model labels on GitHub, select one and retry."
        raise models.ModelError(msg)
    return after


MARKER = "<!-- py-flow:model:v1 "


def history(comments: list[Row]) -> Row:
    """Trust only the repository's maintainers and one complete, versioned record."""
    records = []
    for comment in comments:
        body = comment.get("body") or ""
        if comment.get("author_association") not in TRUSTED or not body.startswith(
            MARKER
        ):
            continue
        value = json.loads(body.removeprefix(MARKER).split(" -->", 1)[0])
        if (
            not isinstance(value, dict)
            or value.get("label") not in CURRENT
            or not isinstance(value.get("auto"), bool)
            or not isinstance(value.get("planner"), bool)
            or not isinstance(value.get("event"), int)
            or not isinstance(value.get("digest"), str)
        ):
            msg = "Invalid managed model comment. Inspect the issue before retrying."
            raise models.ModelError(msg)
        records.append({**value, "id": int(comment["id"])})
    if len(records) > 1:
        msg = "Multiple managed model comments. Resolve them on GitHub before retrying."
        raise models.ModelError(msg)
    return records[0] if records else {}


def save(remote: github_repo.Remote, issue: Issue, record: Row) -> None:
    """Update only our own versioned record, without copying any issue text."""
    ref = issue.record.get("id")
    endpoint = f"issues/comments/{ref}" if ref else f"issues/{issue.number}/comments"
    owner = (
        "pending"
        if "pending" in record
        else "automatic"
        if record["auto"]
        else "manual"
    )
    plan = "separate planner" if record["planner"] else "in-session planning"
    body = f"{MARKER}{json.dumps(record)} -->\npy-flow · {record['label']} ({owner}) · {plan}"
    github_repo.output(
        remote.api(endpoint, "-X", "PATCH" if ref else "POST", "-f", f"body={body}")
    )


def rows(root: Path, remote: github_repo.Remote, numbers: str) -> Row:
    """Batch the optional row hints. Launch always rechecks the individual issue."""
    wanted = {int(n) for n in numbers.split(",") if n}
    configured = workflow_config.load(root).models.get("code")
    result: Row = {
        str(n): {
            "plan": plan_state(root, n),
            "tier": configured.tier if configured else None,
        }
        for n in wanted
    }
    for n in sorted(wanted):
        # Only the shown issues' comments: a repository-wide listing grows without bound.
        try:
            record = history(pages(remote, f"issues/{n}/comments"))
        except models.ModelError:
            continue
        if record:
            result[str(n)].update(label=record["label"], planner=record["planner"])
    return {"repo": f"{remote.owner}/{remote.name}", "issues": result}
