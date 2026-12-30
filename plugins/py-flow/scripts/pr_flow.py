"""Scripted PR flow for issue branches.

Commands: `issue`, `start`, `test`, `check`, `checked`, `status`, `relabel`, `open`, `ship`, `review`, `stop`, `merge`,
`cleanup`, `sweep`, `model`, `session` and `init`.

Run from the main checkout: `pr-flow <cmd> <issue number> ...`; the script
lives in the plugin, the project is the git repository of the current folder. What differs between projects (worktree
setup, the full suite's environment and extra check commands, the UI check) comes from its `workflow.toml` (`workflow_config.py`).
The worktree is `resolved by pr-flow paths <n>`; the branch is the single local `issue/<n>-*` branch.
Success prints one line (`sweep`: one per issue; `ship`: the full-suite line, then its result) and exits 0;
failure prints one line naming the step and the tool's error, exit 1.

CI is the full-suite gate. `ship` runs only the `[test] local_only` selection (the full suite with `no_ci`), pushes,
opens the PR and returns: the merge workflow (`templates/merge.yml`) merges a `merge:auto` PR once CI passes, and
`ship` starts the review app (if configured) for `merge:manual`. With `no_ci`, `ship` merges itself. A pushed
`merge:auto` PR can merge by itself, so `ship` and `open` check `origin/main`, the local tests and the UI check before
the push; `merge` checks them too, and waits for CI. The agent UI check is needed for changes under the
`[visible] paths`, and, once `--visible` was passed, for every later head; it takes a `checked` record for the head.
`ship` stopping for that check says so and exits 3. When GitHub refuses
the merge (required reviews, branch protection, a merge queue), the PR stays open, the issue is set to In review and
the command fails with one line saying why; it is not retried. An issue without a merge label gets the configured
`default_merge`.

Sweep reports open failures, green `merge:auto` PRs that are still open and recently merged runs.

`start` sets the issue's GitHub status to In progress and opening a `merge:manual` PR sets In review; GitHub sets
Done itself when the issue closes. `cleanup` and `sweep` close an issue still open after its PR merged into main
(GitHub leaves it open after a merge by the workflow's token). A status that can't be set is a warning, never a failed step. Where
the repository's host has no issue statuses (`github_repo.py`), nothing is set and nothing warned: issues are only
open or closed, and `status` says so.

`init` prepares a repository (`repo_init.py`). Works on Windows and macOS, against github.com and enterprise hosts.

`test`, `merge` and `ship` can run past the Bash tool's 10-minute limit, so run them in the background.
"""

import argparse
import contextlib
import hashlib
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
from datetime import UTC, datetime, timedelta
from itertools import takewhile
from pathlib import Path
from typing import TYPE_CHECKING, Any, NoReturn, TextIO

# The tests load this file by path, so its folder is not on the path by itself.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import dashboard_events
import github_repo
import issue_models
import launch
import models
import profiles
import repo_init
import upgrade
import workflow_config
import workflow_paths
import worktree_removal as removal

if TYPE_CHECKING:
    from collections.abc import Callable

RECORD = "pr-flow-full-suite-ok"
LOCAL_RECORD = "pr-flow-local-tests-ok"
MERGE_WORKFLOW = ".github/workflows/merge.yml"
SUITE_LOG = "pr-flow-failed-step.log"  # what the step that failed `test` printed
UI_RECORD = "pr-flow-ui-check-ok"
UI_VISIBLE = "pr-flow-ui-check-visible"  # marker: `--visible` was passed once
NEEDS_CHECK_EXIT = 3  # not 1 (failure) or 2 (usage errors)
PR_HEAD_WAIT = 30  # seconds for GitHub to show a pushed commit on the PR
PR_HEAD_POLL = 2
SWEEP_STATE = "plans/sweep-state.txt"  # when `sweep` last looked (local only)
TIMESTAMP = "%Y-%m-%dT%H:%M:%SZ"
FIRST_SWEEP_DAYS = 7  # how far back the first sweep looks for merged PRs
CI_RUNNING = "CI in progress"
CI_UNREAD = "CI not checked: gh run list failed"
MERGE_LABELS = ("merge:auto", "merge:manual")
# Whose comments may state requirements: on a public repository anyone can comment.
TRUSTED = {"OWNER", "MEMBER", "COLLABORATOR"}
# GitHub's own issue statuses; the closing ones are left to GitHub.
STATUSES = {
    "backlog": "Backlog",
    "in-progress": "In progress",
    "in-review": "In review",
}
SLUG = re.compile(r"[a-z0-9]+(-[a-z0-9]+)*")
SHA_PREFIX = re.compile(r"[0-9a-f]{7,40}")
SCREENSHOT = re.compile(r"\d{2,}-[a-z0-9_-]+\.png")  # not error.png
APP_START_WAIT = 90  # seconds for the review app to accept connections
APP_START_POLL = 1
SHOWN_CHANGES = 5  # changed files of a half-removed worktree named in a message
APP_STOP_WAIT = 5  # seconds for the app's process group to end before it is killed
APP_STOP_POLL = 0.1
# What `gh pr merge` says when the repository's rules refuse a merge.
REFUSAL = re.compile(
    r"base branch policy|protected branch|rule violations", re.IGNORECASE
)


class FlowError(Exception):
    """A step failed; the message names the step and the tool's error."""


class NeedsUiCheckError(FlowError):
    """The merge gate refused: no UI check record for the PR head."""


class ShipStoppedError(Exception):
    """`ship` stopped on purpose before pushing or merging; the message is its result line."""


def fail(step: str, detail: str) -> NoReturn:
    """Raise FlowError with the one-line message `<step> failed: <detail>`."""
    message = f"{step} failed: {detail}"
    raise FlowError(message)


def run_raw(
    args: list[str],
    env: dict[str, str] | None = None,
    cwd: Path | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run `args` and return the result, whatever the exit code."""
    return subprocess.run(
        args,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=None if env is None else {**os.environ, **env},
        cwd=cwd,
        check=False,
    )


def run(
    step: str,
    args: list[str],
    env: dict[str, str] | None = None,
    cwd: Path | None = None,
) -> str:
    """Run `args` and return its stdout; raise FlowError naming `step` when it exits non-zero."""
    result = run_raw(args, env, cwd)
    if result.returncode != 0:
        lines = (result.stderr or result.stdout or "").strip().splitlines()
        fail(step, lines[-1] if lines else f"exit {result.returncode}")
    return result.stdout


def project_root() -> Path:
    """Return the main checkout: `CLAUDE_PROJECT_DIR`, else the parent of the git common dir (works inside a worktree)."""
    env = os.environ.get("CLAUDE_PROJECT_DIR")
    if env:
        return Path(env)
    common = run(
        "git rev-parse",
        ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
    ).strip()
    return Path(common).parent


def issue_branches(root: Path, number: int) -> list[str]:
    """Return the local `issue/<number>-*` branches."""
    out = run(
        "find branch",
        [
            "git",
            "-C",
            str(root),
            "branch",
            "--list",
            f"issue/{number}-*",
            "--format=%(refname:short)",
        ],
    )
    return out.split()


def find_branch(root: Path, number: int) -> str:
    """Return the single local `issue/<number>-*` branch."""
    branches = issue_branches(root, number)
    if len(branches) != 1:
        fail(
            "find branch",
            f"expected one issue/{number}-* branch, found {len(branches)}",
        )
    return branches[0]


def worktree(root: Path, number: int) -> Path:
    """Return the issue's worktree path; fail unless it is a working git worktree."""
    path = worktree_path(root, number)
    if not path.is_dir():
        fail("find worktree", f"{path} does not exist")
    require_worktree(path)
    return path


def worktree_path(root: Path, number: int) -> Path:
    """Return where the issue's worktree belongs, whether or not it is there."""
    return workflow_paths.worktree(root, number)


def require_worktree(wt: Path) -> None:
    """Refuse a folder without its git dir: git run in it would use the main checkout."""
    if not removal.is_worktree(wt):
        fail(
            "find worktree",
            f"{wt} is not a git worktree (half removed?): `cleanup` removes it once "
            "its PR is merged",
        )


def require_clean(wt: Path) -> None:
    """Refuse a worktree with uncommitted changes."""
    require_worktree(wt)
    if run("git status", ["git", "-C", str(wt), "status", "--porcelain"]).strip():
        fail("git status", f"worktree {wt} is dirty")


def record_path(wt: Path, name: str = RECORD) -> Path:
    """Return a record file, inside the worktree's own git dir (never committed)."""
    git_dir = run(
        "git dir", ["git", "-C", str(wt), "rev-parse", "--absolute-git-dir"]
    ).strip()
    return Path(git_dir) / name


def head_sha(wt: Path) -> str:
    """Return the commit the worktree is at."""
    return run(
        "git rev-parse HEAD", ["git", "-C", str(wt), "rev-parse", "HEAD"]
    ).strip()


def load_config(root: Path) -> workflow_config.Config:
    """Return the project's workflow settings; fail with one line naming a wrong key."""
    try:
        return workflow_config.load(root)
    except workflow_config.ConfigError as error:
        fail("config", str(error))


def config_name(root: Path) -> str:
    """Name the selected settings file in diagnostics."""
    return workflow_paths.locate(root, "workflow.toml").relative_to(root).as_posix()


def visible_config(root: Path, why: str) -> workflow_config.Visible:
    """Return the `[visible]` settings; fail saying `why` they are needed when missing."""
    visible = load_config(root).visible
    if visible is None:
        fail("config", f"{why} needs a [visible] section in {config_name(root)}")
    return visible


def copy_from_main(root: Path, wt: Path, paths: tuple[str, ...]) -> None:
    """Copy the configured files and folders of the main checkout into the worktree."""
    for path in paths:
        source, target = root / path, wt / path
        try:
            if source.is_dir():
                shutil.copytree(source, target, dirs_exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, target)
        except OSError as error:
            fail("copy", f"{path}: {' '.join(str(error).split())}")


def run_configured(step: str, command: tuple[str, ...], wt: Path) -> str:
    """Run a configured command in the worktree, its program found as `launchable` does.

    A failure names the configured program, not the path it was found at.
    """
    args = workflow_config.launchable(command, wt)
    try:
        return run(step, args, cwd=wt)
    except OSError as error:  # the program can't be launched at all
        fail(step, f"{command[0]}: {' '.join(str(error).split())}")


def run_suite_step(
    step: str, command: tuple[str, ...], wt: Path, env: dict[str, str] | None = None
) -> None:
    """Run a step of `test` or `ship`; a failure names the file holding its whole output."""
    try:
        result = run_raw(workflow_config.launchable(command, wt), env, wt)
    except OSError as error:  # the program can't be launched at all
        fail(step, f"{command[0]}: {' '.join(str(error).split())}")
    if result.returncode != 0:
        log = record_path(wt, SUITE_LOG)
        log.write_text(result.stdout + result.stderr, encoding="utf-8")
        lines = (result.stdout or result.stderr).strip().splitlines()
        last = lines[-1] if lines else f"exit {result.returncode}"
        fail(step, f"{last}; whole output in {log}")


def set_up(root: Path, wt: Path, settings: workflow_config.Worktree) -> list[str]:
    """Copy and run the setup commands in a new worktree; return their last lines."""
    copy_from_main(root, wt, settings.copy)
    notes = []
    for command in settings.setup:
        args = workflow_config.substitute(command, root=str(root), worktree=str(wt))
        lines = run_configured("setup", tuple(args), wt).strip().splitlines()
        if lines:
            notes.append(lines[-1].strip())
    return notes


def remove_new_worktree(root: Path, wt: Path, branch: str) -> str:
    """Remove a worktree `start` has just created, and its branch; say what happened."""
    for args in (
        ["git", "-C", str(root), "worktree", "remove", "--force", str(wt)],
        ["git", "-C", str(root), "branch", "-D", branch],
    ):
        result = run_raw(args)
        if result.returncode != 0:
            lines = (result.stderr or result.stdout).strip().splitlines()
            detail = lines[-1] if lines else f"exit {result.returncode}"
            return f"could not remove the new worktree and branch: {detail}"
    return "the new worktree and branch were removed"


def set_status(
    root: Path, number: int, status: str, *, session: str | None = None
) -> tuple[github_repo.Remote, github_repo.Statuses]:
    """Set the issue's status where the repository has statuses; return what it has."""
    remote = None
    try:
        remote = github_repo.origin(root)
        found = github_repo.statuses(root, remote, number)
        if found.available:
            options = (
                "--method",
                "PATCH",
                "-f",
                f"status={STATUSES[status]}",
                "--silent",
            )
            run("set status", remote.api(f"issues/{number}", *options), cwd=root)
            if not session and status in {"in-progress", "in-review"}:
                dashboard_events.notify(remote.slug, number, "in-work")
    except github_repo.RepoError as error:
        fail("set status", str(error))
    finally:
        # The worktree is ready even if the host lacks statuses or the update failed.
        if session and remote:
            dashboard_events.notify(remote.slug, number, "in-work", session=session)
    return remote, found


def cmd_status(root: Path, number: int, status: str) -> str:
    """Set the issue's GitHub status (setting one reopens a closed issue).

    Without statuses nothing is sent; the first time, say that the host has none.
    """
    remote, found = set_status(root, number, status)
    if found.available:
        return f"#{number}: status {STATUSES[status]}"
    if found.told:
        return f"#{number}: no status set (open/closed only)"
    try:
        github_repo.mark_told(root, remote)
    except github_repo.RepoError as error:
        fail("set status", str(error))
    return f"#{number}: issue statuses are not available on {remote.host}: open/closed only"


def cmd_phase(root: Path, number: int, phase: str) -> str:
    """Record or clear the issue's local dashboard review phase."""
    if number < 1:
        fail("phase", "issue number must be positive")
    remote = github_repo.origin(root)
    dashboard_events.notify(remote.slug, number, phase)
    return f"#{number}: phase {phase}"


def try_status(
    root: Path, number: int, status: str, *, session: str | None = None
) -> None:
    """Set the status as a side step of another command: a failure only warns."""
    try:
        set_status(root, number, status, session=session)
    except FlowError as error:
        emit(sys.stderr, f"#{number}: warning: status {status} not set: {error}")


def cmd_start(root: Path, number: int, slug: str, base: str = "main") -> str:
    """Create the issue's worktree from origin/<base>, set it up as configured and sync it."""
    if not SLUG.fullmatch(slug):
        fail("slug", f"{slug!r} must match {SLUG.pattern}")
    settings = load_config(root).worktree
    wt = worktree_path(root, number)
    if wt.exists():
        fail("start", f"{wt} already exists")
    branches = issue_branches(root, number)
    if branches:
        fail("start", f"branch {branches[0]} already exists")
    for path in settings.copy:
        if not (root / path).exists():
            fail("copy", f"{root / path} does not exist")
    branch = f"issue/{number}-{slug}"
    run("git fetch", ["git", "-C", str(root), "fetch", "origin"])
    run(
        "git worktree add",
        [
            *("git", "-C", str(root), "worktree", "add", str(wt)),
            *("-b", branch, f"origin/{base}"),
        ],
    )
    try:
        notes = set_up(root, wt, settings)
    except FlowError as error:
        message = f"{error}; {remove_new_worktree(root, wt, branch)}"
        raise FlowError(message) from error
    run("uv sync", ["uv", "--directory", str(wt), "sync", *settings.sync])
    line = f"#{number}: worktree {wt.relative_to(root).as_posix()} on {branch} at {head_sha(wt)[:8]}"
    try_status(root, number, "in-progress", session=dashboard_events.session_key())
    return ", ".join([line, *notes])


def cmd_test(root: Path, number: int) -> str:
    """Run the full suite in parallel in the worktree, then the `[[check.commands]]`.

    Record the head SHA when all passed.
    """
    wt = worktree(root, number)
    require_clean(wt)
    config = load_config(root)
    env = config.test_env
    record = record_path(wt)
    record.unlink(missing_ok=True)
    head = head_sha(wt)
    run_suite_step(
        "full suite",
        (
            *("uv", "run", "--directory", str(wt), "pytest"),
            *("-m", "slow or not slow", "-n", "auto", "-q"),
        ),
        wt,
        env,
    )
    for command in config.check_commands:
        run_suite_step(command.name, command.command, wt)
    record.write_text(head, encoding="utf-8")
    names = ", ".join(["full suite", *(x.name for x in config.check_commands)])
    return f"#{number}: {names} passed at {head[:8]}"


def run_local_tests(root: Path, number: int) -> str:
    """Run the `[test] local_only` selection and record the head; say so when there is none."""
    wt = worktree(root, number)
    config = load_config(root)
    head = head_sha(wt)
    if recorded(wt, head):
        return f"#{number}: full suite already passed at {head[:8]}"
    if not config.local_only:
        return f"#{number}: no local tests configured, CI runs the suite"
    if recorded(wt, head, LOCAL_RECORD):
        return f"#{number}: local tests already passed at {head[:8]}"
    record = record_path(wt, LOCAL_RECORD)
    record.unlink(missing_ok=True)
    run_suite_step(
        "local tests",
        (
            *("uv", "run", "--directory", str(wt), "pytest"),
            *("-m", "slow or not slow", "-n", "auto", "-q"),
            *config.local_only,
        ),
        wt,
        config.test_env,
    )
    record.write_text(head, encoding="utf-8")
    return f"#{number}: local tests passed at {head[:8]}"


def cmd_issue(root: Path, number: int) -> str:
    """Return the issue as JSON, with only the comments of the repository's own people."""
    out = run(
        "gh issue view",
        [
            *("gh", "issue", "view", str(number)),
            *("--json", "title,body,author,labels,state,comments"),
            "--repo",
            github_repo.origin(root).slug,
        ],
        cwd=root,
    )
    issue = json.loads(out)
    comments = issue["comments"]
    shown = [x for x in comments if x.get("authorAssociation") in TRUSTED]
    issue["comments"] = shown
    if len(shown) < len(comments):
        hidden = len(comments) - len(shown)
        issue["hidden_comments"] = f"{hidden} by people outside the repository"
    return json.dumps(issue, ensure_ascii=False, indent=1)


def issue_info(root: Path, number: int) -> tuple[str, list[str]]:
    """Return the issue's title and its merge labels."""
    out = run(
        "gh issue view",
        [
            "gh",
            "issue",
            "view",
            str(number),
            "--json",
            "title,labels",
            "--jq",
            '.title, (.labels[].name | select(startswith("merge:")))',
        ],
        cwd=root,
    )
    if not out.strip():
        fail("gh issue view", f"no title returned for issue #{number}")
    title, *labels = out.splitlines()
    return title, labels


def merge_label(root: Path, number: int, labels: list[str]) -> str:
    """Return the issue's single merge label, or the configured default when it has none."""
    found = [label for label in labels if label in MERGE_LABELS]
    default = load_config(root).default_merge
    if not found and default:
        return f"merge:{default}"
    if len(found) != 1:
        fail(
            "merge label",
            f"issue #{number} needs exactly one of {', '.join(MERGE_LABELS)}",
        )
    return found[0]


CHECK_LIMIT = 100
CI_WAIT = 1800
CI_POLL = 10
CI_FIELDS = "headRefOid,state,statusCheckRollup,labels,baseRefName,number"


def check_results(pr: dict[str, Any]) -> tuple[bool, list[str]]:
    """Return pending flag and links to unsuccessful checks."""
    checks = pr.get("statusCheckRollup")
    if not isinstance(checks, list) or len(checks) >= CHECK_LIMIT:
        fail("CI", "missing or potentially truncated checks")
    failures = []
    pending = False
    for check in checks:
        if not isinstance(check, dict):
            fail("CI", "invalid check")
        if check.get("__typename") == "CheckRun":
            state = check.get("status")
            if state == "COMPLETED":
                state = check.get("conclusion")
            elif state not in (
                "PENDING",
                "QUEUED",
                "IN_PROGRESS",
                "WAITING",
                "REQUESTED",
            ):
                fail("CI", "unknown check status")
            link = check.get("detailsUrl")
        elif check.get("__typename") == "StatusContext":
            state = check.get("state")
            link = check.get("targetUrl")
        else:
            fail("CI", "unknown check type")
        if state in (
            "PENDING",
            "QUEUED",
            "IN_PROGRESS",
            "WAITING",
            "REQUESTED",
            "EXPECTED",
        ):
            pending = True
        elif state not in ("SUCCESS", "SKIPPED", "NEUTRAL"):
            failures.append(f"{state or 'unknown'} {link or pr.get('url', '')}")
    return pending, failures


def wait_for_ci(root: Path, url: str, head: str) -> dict[str, Any]:
    """Require two consistent green snapshots to allow checks to register."""
    no_ci = load_config(root).no_ci
    deadline = time.monotonic() + CI_WAIT
    previous = None
    while True:
        raw = run(f"CI {url}", ["gh", "pr", "view", url, "--json", CI_FIELDS], cwd=root)
        try:
            pr = json.loads(raw)
        except json.JSONDecodeError:
            fail("CI", f"{url} unreadable results")
        if (
            not isinstance(pr, dict)
            or pr.get("state") != "OPEN"
            or pr.get("headRefOid") != head
        ):
            fail(
                "CI",
                f"{url} no longer open at {head[:8]}, discard results and verify current head",
            )
        pr["url"] = url
        pending, failures = check_results(pr)
        if failures:
            fail("CI", f"{url} at {head[:8]} " + ", ".join(failures))
        checks = pr["statusCheckRollup"]
        if not checks and no_ci:
            emit(sys.stdout, f"{url} no CI configured (no_ci = true)")
            return pr
        if checks and not pending and previous == checks:
            return pr
        previous = None if pending else checks
        if time.monotonic() >= deadline:
            reason = "checks pending or changing" if checks else "no checks registered"
            fail("CI", f"{url} timed out at {head[:8]} ({reason})")
        time.sleep(CI_POLL)


def cmd_open(
    root: Path, number: int, body: str, base: str = "main", *, visible: bool = False
) -> str:
    """Push the branch and open the PR against `base` with the merge label; don't wait for CI.

    A stacked PR (a base other than main) is always `merge:manual`. A branch for
    main has to contain it, so that the second of two PRs takes the first one in. A `merge:auto`
    PR can merge by itself once pushed, so its gates come before the push.
    """
    wt = worktree(root, number)
    branch = find_branch(root, number)
    require_clean(wt)
    title, labels = issue_info(root, number)
    label = "merge:manual" if base != "main" else merge_label(root, number, labels)
    head = head_sha(wt)
    pr = lookup_pr(root, branch)
    if pr is not None and pr["state"] != "OPEN":
        pr = None
    auto = label == "merge:auto"
    if auto and pr is not None and "merge:manual" in label_names(pr):
        fail(
            "merge label",
            f"PR #{pr.get('number')} is labeled merge:manual: remove that label "
            "for it to merge by itself",
        )
    if base == "main":
        require_main(root, head, head[:8])
    if auto:
        require_local_tests(root, wt, head)
        require_ui_check(root, wt, head, head[:8], visible=visible)
    else:
        try_status(root, number, "in-progress")
    # Label before the push: fast CI must not finish before the label is there.
    url = "" if pr is None else str(pr["url"])
    if url:
        run("gh pr edit", ["gh", "pr", "edit", url, "--add-label", label], cwd=root)
    push = ("git", "-C", str(root), "push", "-u", "origin", branch)
    run_suite_step("git push", push, wt)
    # Review is over once the branch is pushed, even if the agent forgot to say so.
    with contextlib.suppress(github_repo.RepoError):
        dashboard_events.notify(github_repo.origin(root).slug, number, "clear")
    if not url:
        created = run(
            "gh pr create",
            [
                *("gh", "pr", "create", "--base", base, "--head", branch),
                *("--title", f"#{number}: {title}"),
                *("--body-file", str(Path(body).resolve())),
                *("--label", label),
            ],
            cwd=root,
        )
        url = created.strip().splitlines()[-1]
        dashboard_events.pull_request(url, "pr-opened")
    wait_for_pr_head(root, branch, head)
    # A `merge:auto` PR waits for nobody: it stays in progress until it merges.
    try_status(root, number, "in-review" if label == "merge:manual" else "in-progress")
    return url


def lookup_pr(root: Path, branch: str) -> dict[str, Any] | None:
    """Return the PR of `branch` (open first, then merged, then any), or None."""
    out = run(
        "gh pr list",
        [
            "gh",
            "pr",
            "list",
            "--head",
            branch,
            "--state",
            "all",
            "--json",
            "number,state,headRefOid,baseRefName,labels,url,isCrossRepository,headRefName",
        ],
        cwd=root,
    )
    prs: list[dict[str, Any]] = json.loads(out or "[]")
    for state in ("OPEN", "MERGED"):
        for pr in prs:
            if pr["state"] == state:
                return pr
    return prs[0] if prs else None


def find_pr(root: Path, branch: str) -> dict[str, Any]:
    """Return the PR of `branch`; fail when there is none."""
    pr = lookup_pr(root, branch)
    if pr is None:
        fail("find PR", f"no pull request for {branch}")
    return pr


def cmd_relabel(root: Path, number: int) -> str:
    """Switch the issue and its open PR, if there is one, to `merge:manual`."""
    branches = issue_branches(root, number)
    branch = find_branch(root, number) if branches else None
    swap = ["--remove-label", "merge:auto", "--add-label", "merge:manual"]
    run("gh issue edit", ["gh", "issue", "edit", str(number), *swap], cwd=root)
    pr = None if branch is None else lookup_pr(root, branch)
    if pr is None or pr["state"] != "OPEN":
        return f"#{number}: issue relabeled merge:manual; no open PR"
    run("gh pr edit", ["gh", "pr", "edit", str(pr["number"]), *swap], cwd=root)
    return f"#{number}: issue and PR #{pr['number']} relabeled merge:manual"


def mark_visible(root: Path, wt: Path) -> None:
    """Require the UI check for this worktree from now on, whatever its head."""
    visible_config(root, "--visible")
    record_path(wt, UI_VISIBLE).write_text("", encoding="utf-8")


def ui_check_needed(root: Path, wt: Path, head: str, *, visible: bool) -> bool:
    """Return whether merging `head` needs the UI check: a visible change or a UI path."""
    settings = load_config(root).visible
    if settings is None:
        return False
    if visible or record_path(wt, UI_VISIBLE).is_file():
        return True
    # --no-renames: a file moved out of a UI folder lists its old path too.
    out = run(
        "git diff",
        [
            *("git", "-C", str(root), "-c", "core.quotepath=off", "diff"),
            *("--name-only", "--no-renames", f"origin/main...{head}"),
        ],
    )
    return any(settings.matches(path) for path in out.splitlines())


def view_merge_state(root: Path, num: int) -> dict[str, Any] | None:
    """Return the PR's state as GitHub sees it for merging, or None when it can't be read."""
    result = run_raw(
        [
            *("gh", "pr", "view", str(num)),
            *("--json", "state,mergeStateStatus,reviewDecision"),
        ],
        cwd=root,
    )
    if result.returncode != 0:
        return None
    try:
        seen = json.loads(result.stdout)
    except ValueError:
        return None
    return seen if isinstance(seen, dict) else None


def merge_error(output: str) -> str:
    """Return the line of `gh pr merge`'s output that says why it did not merge."""
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    if not lines:
        return "no reason given"
    index = next(
        (i for i, line in enumerate(lines) if REFUSAL.search(line)),
        next((i for i, line in enumerate(lines) if not line.startswith("!")), 0),
    )
    reason = lines[index].removeprefix("X ")
    # A bare heading of the rule violations: the rule follows on the next line.
    if reason.lower().endswith("rule violations found") and lines[index + 1 :]:
        reason = f"{reason}: {lines[index + 1]}"
    return reason


def is_refusal(output: str, seen: dict[str, Any] | None) -> bool:
    """Return whether the repository's rules refused the merge, not an error or a conflict."""
    if REFUSAL.search(output):
        return True
    if seen is None or seen.get("state") != "OPEN":
        return False
    if seen.get("mergeStateStatus") in {"DIRTY", "BEHIND"}:
        return False
    return seen.get("mergeStateStatus") == "BLOCKED" or seen.get("reviewDecision") in {
        "REVIEW_REQUIRED",
        "CHANGES_REQUESTED",
    }


def squash_merge(root: Path, number: int, pr: dict[str, Any]) -> bool:
    """Squash-merge the PR at the checked head, in one try.

    Return whether GitHub confirms the merge: False when `gh` succeeded but the PR's
    state can't be read.
    """
    num = pr["number"]
    result = run_raw(
        [
            *("gh", "pr", "merge", str(num), "--squash"),
            *("--match-head-commit", pr["headRefOid"]),
        ],
        cwd=root,
    )
    seen = view_merge_state(root, num)
    if seen is not None and seen.get("state") == "MERGED":
        return True
    if result.returncode == 0:
        if seen is None:
            return False  # `cleanup` checks the state again before removing anything
        # A merge queue or auto-merge: `gh` succeeds without merging.
        reason = "queued or set to merge automatically"
    else:
        output = result.stderr or result.stdout
        reason = merge_error(output)
        if not is_refusal(output, seen):
            fail("gh pr merge", reason)
    try_status(root, number, "in-review")
    message = f"#{number}: PR {pr['url']} open, not merged: {reason}"
    raise FlowError(message)


def label_names(pr: dict[str, Any]) -> list[str]:
    """Return the names of the PR's labels."""
    return [
        str(label.get("name"))
        for label in pr.get("labels") or []
        if isinstance(label, dict)
    ]


def require_auto(pr: dict[str, Any]) -> None:
    """Check merge permission against the latest PR metadata."""
    num = pr.get("number")
    labels = label_names(pr)
    if "merge:auto" not in labels or "merge:manual" in labels:
        fail("merge", f"PR #{num} is not labeled merge:auto")
    base = pr.get("baseRefName")
    if base != "main":
        fail("merge", f"PR #{num} is based on {base}, not main")


def require_main(root: Path, head: str, what: str) -> None:
    """Refuse a head without a freshly fetched `origin/main`."""
    run("git fetch", ["git", "-C", str(root), "fetch", "origin"])
    contains = run_raw(
        ["git", "-C", str(root), "merge-base", "--is-ancestor", "origin/main", head]
    )
    if contains.returncode not in {0, 1}:
        fail("git merge-base", (contains.stderr.strip().splitlines() or ["error"])[-1])
    if contains.returncode == 1:
        fail(
            "merge",
            f"{what} does not contain origin/main: merge origin/main into the "
            "branch (no rebase, no force-push), then ship again",
        )


def recorded(wt: Path, head: str, name: str = RECORD) -> bool:
    """Return whether the record `name` is for `head`."""
    record = record_path(wt, name)
    return record.is_file() and record.read_text(encoding="utf-8").strip() == head


def require_local_tests(root: Path, wt: Path, head: str) -> None:
    """Require the records that apply: the full suite with `no_ci`, else `local_only`."""
    config = load_config(root)
    if recorded(wt, head):
        return
    if config.no_ci:
        fail("merge", f"no full-suite record for head {head[:8]}: run test first")
    if config.local_only and not recorded(wt, head, LOCAL_RECORD):
        fail("merge", f"no local-tests record for head {head[:8]}: run ship first")


def require_ui_check(
    root: Path, wt: Path, head: str, what: str, *, visible: bool
) -> None:
    """Refuse a head that needs the agent UI check and has no record of it."""
    needed = ui_check_needed(root, wt, head, visible=visible)
    if needed and ui_check_record(wt, head=head) is None:
        message = (
            f"merge failed: {what} needs the agent UI check at {head[:8]}: "
            "run check/checked, then ship again"
        )
        raise NeedsUiCheckError(message)


def cmd_merge(root: Path, number: int, *, visible: bool = False) -> str:
    """Squash-merge a `merge:auto` PR once the gates pass, then clean up."""
    wt = worktree(root, number)
    if visible:
        mark_visible(root, wt)
    pr = find_pr(root, find_branch(root, number))
    num, head = pr["number"], pr["headRefOid"]
    if pr["state"] != "OPEN":
        fail("merge", f"PR #{num} is {pr['state']}, not OPEN")
    require_auto(pr)
    require_auto(wait_for_ci(root, pr["url"], head))
    require_main(root, head, f"PR #{num}")
    require_local_tests(root, wt, head)
    require_ui_check(root, wt, head, f"PR #{num}", visible=visible)
    return clean_up_merged(root, number, pr, confirmed=squash_merge(root, number, pr))


def clean_up_merged(
    root: Path, number: int, pr: dict[str, Any], *, confirmed: bool
) -> str:
    """Clean up after the merge; unless GitHub `confirmed` it, a failure is the command's."""
    if confirmed:
        dashboard_events.pull_request(pr["url"], "pr-merged")
    try:
        cleaned = cmd_cleanup(root, number)
    except FlowError as error:
        if not confirmed:
            message = f"#{number}: PR {pr['url']} merge state unknown: {error}"
            raise FlowError(message) from error
        return f"#{number}: merged PR #{pr['number']}; cleanup skipped: {error}"
    return f"#{number}: merged PR #{pr['number']}; {cleaned}"


def app_file(root: Path, number: int) -> Path:
    """Return the file recording an issue's running review app (outside the worktree)."""
    return workflow_paths.locate(root, f"apps/{number}.json")


def signal_group(pgid: int, number: int) -> bool:
    """Send a signal to a process group (not on Windows); False when there is none to reach."""
    if sys.platform == "win32":
        return False
    try:
        os.killpg(pgid, number)
    except OSError:
        return False
    return True


def kill_tree(pid: int) -> None:
    """Stop the app's process and its children; ones already gone are fine.

    Off Windows the app leads its own process group (`cmd_review`), which ends as a
    whole: asked first, killed when it is still there after `APP_STOP_WAIT`.
    """
    if sys.platform == "win32":
        run_raw(["taskkill", "/PID", str(pid), "/T", "/F"])
        return
    if not signal_group(pid, signal.SIGTERM):
        return
    deadline = time.monotonic() + APP_STOP_WAIT
    while time.monotonic() < deadline:
        # `check` stops an app it started itself: reap it, or the group never empties.
        with contextlib.suppress(ChildProcessError):
            os.waitpid(pid, os.WNOHANG)
        if not signal_group(pid, 0):
            return
        time.sleep(APP_STOP_POLL)
    signal_group(pid, signal.SIGKILL)


def stop_app(root: Path, number: int) -> bool:
    """Stop the issue's review app, if one runs; return whether there was one.

    The record outlives a crash or a restart, and its pid then goes to another process:
    only one that began when the app did is stopped.
    """
    record = app_file(root, number)
    if not record.is_file():
        return False
    try:
        app = json.loads(record.read_text(encoding="utf-8"))
        pid, started = int(app["pid"]), app["started"]
    except ValueError, KeyError, TypeError:
        pid, started = 0, ""
    # Off Windows a group can outlive its leader, and no new process gets its number.
    ours = bool(started) and removal.started(pid) in {started, ""}
    if ours:
        kill_tree(pid)
    record.unlink(missing_ok=True)
    return ours


def free_port() -> int:
    """Return a TCP port that is free on localhost right now."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def port_open(port: int) -> bool:
    """Return whether something accepts connections on the localhost port."""
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            return True
    except OSError:
        return False


def cmd_review(root: Path, number: int) -> str:
    """Start the worktree's review app (`[visible] review_app`, else `app`) and return its link."""
    app = visible_config(root, "the review app").review_command
    if not app:
        fail(
            "config",
            f"the review app needs [visible] review_app or app in {config_name(root)}",
        )
    return start_app(root, number, app)


def start_app(root: Path, number: int, app: tuple[str, ...]) -> str:
    """Start `app` for the issue's worktree and return its link."""
    wt = worktree(root, number)
    stop_app(root, number)
    port = free_port()
    record = app_file(root, number)
    record.parent.mkdir(parents=True, exist_ok=True)
    command = [
        *("uv", "run", "--directory", str(wt)),
        *workflow_config.substitute(app, worktree=str(wt), port=str(port)),
    ]
    flags = 0
    if sys.platform == "win32":
        # A hidden console the whole tree shares: with DETACHED_PROCESS `uv` has none,
        # and Windows opens a visible one for each console program it starts.
        flags = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
    with record.with_suffix(".log").open("wb") as log:
        process = subprocess.Popen(
            command,
            cwd=root,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            creationflags=flags,
            # Off Windows: its own process group, which `kill_tree` ends as a whole.
            start_new_session=sys.platform != "win32",
        )
    started = removal.started(process.pid)
    app_record = {"pid": process.pid, "port": port, "started": started}
    record.write_text(json.dumps(app_record), encoding="utf-8")
    deadline = time.monotonic() + APP_START_WAIT
    while not port_open(port):
        if process.poll() is not None or time.monotonic() > deadline:
            stop_app(root, number)
            fail(
                "start app",
                f"no answer on port {port}; see {record.with_suffix('.log')}",
            )
        time.sleep(APP_START_POLL)
    return f"#{number}: review app at http://localhost:{port}"


def cmd_stop(root: Path, number: int) -> str:
    """Stop the issue's review app."""
    if stop_app(root, number):
        return f"#{number}: review app stopped"
    return f"#{number}: no review app running"


def cmd_check(root: Path, number: int, steps: str, out: str) -> str:
    """Start the app, take the screenshots of the step file and always stop the app."""
    wt = worktree(root, number)
    visible = visible_config(root, "check")
    script = visible.screenshots
    if not script:
        fail("config", f"check needs [visible] screenshots in {config_name(root)}")
    app = visible.app
    if not app:
        fail("config", f"check needs [visible] app in {config_name(root)}")
    require_clean(wt)
    head = head_sha(wt)
    out_dir = Path(out).resolve()
    # A branch from before the screenshot script uses the main checkout's.
    checkout = wt if (wt / script).is_file() else root
    command = [
        *("uv", "--directory", str(checkout), "run", "python"),
        *(script, "run", "--issue", str(number)),
        *("--steps", str(Path(steps).resolve()), "--out", str(out_dir)),
    ]
    try:
        try:
            start_app(root, number, app)
            run("screenshots", command)
        finally:
            stop_app(root, number)
    except FlowError as error:
        message = f"{error}; app stopped"
        raise FlowError(message) from error
    count = sum(1 for path in out_dir.glob("*.png") if SCREENSHOT.fullmatch(path.name))
    return f"#{number}: {count} screenshots of {head[:8]} in {out_dir}; app stopped"


def ui_check_record(wt: Path, head: str | None = None) -> dict[str, Any] | None:
    """Return the UI check record if it is for `head` (default: the worktree HEAD)."""
    path = record_path(wt, UI_RECORD)
    if not path.is_file():
        return None
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        return None
    wanted = head_sha(wt) if head is None else head
    if not isinstance(record, dict) or record.get("head") != wanted:
        return None
    return record


def cmd_checked(root: Path, number: int, note: str, head: str | None = None) -> str:
    """Record that the agent UI check was done at the worktree HEAD."""
    wt = worktree(root, number)
    text = " ".join(note.splitlines()).strip()
    if not text:
        fail("note", "--note is empty")
    if head is not None and not SHA_PREFIX.fullmatch(head.lower()):
        fail("head", f"--head {head!r} must be at least 7 hex characters of a commit")
    require_clean(wt)
    current = head_sha(wt)
    if head is not None and not current.startswith(head.lower()):
        fail("head", f"worktree HEAD is {current[:8]}, not {head}")
    record_path(wt, UI_RECORD).write_text(
        json.dumps({"head": current, "note": text}), encoding="utf-8"
    )
    return f"#{number}: UI check recorded at {current[:8]}"


def wait_for_pr_head(root: Path, branch: str, head: str) -> None:
    """Wait until the PR shows `head` (GitHub can lag a push)."""
    deadline = time.monotonic() + PR_HEAD_WAIT
    while True:
        pr = lookup_pr(root, branch)
        if pr is not None and pr["headRefOid"] == head:
            return
        if time.monotonic() > deadline:
            seen = "no PR" if pr is None else f"PR at {pr['headRefOid'][:8]}"
            fail("PR head", f"{seen}, not at {head[:8]} after {PR_HEAD_WAIT} s")
        time.sleep(PR_HEAD_POLL)


def cmd_ship(root: Path, number: int, body: str, *, visible: bool = False) -> str:
    """Test what CI can't, push and open the PR; then leave the merge to CI or review it."""
    wt = worktree(root, number)
    if visible:
        mark_visible(root, wt)
    require_clean(wt)
    label = merge_label(root, number, issue_info(root, number)[1])
    config = load_config(root)
    head = head_sha(wt)
    if not config.no_ci:
        emit(sys.stdout, run_local_tests(root, number))
        if config.check_commands:
            names = ", ".join(x.name for x in config.check_commands)
            emit(sys.stdout, f"#{number}: not run here, CI must cover: {names}")
    elif recorded(wt, head):
        emit(sys.stdout, f"#{number}: full suite already passed at {head[:8]}")
    else:
        emit(sys.stdout, cmd_test(root, number))
    pr = lookup_pr(root, find_branch(root, number))
    pushed = pr is not None and pr["state"] == "OPEN" and pr["headRefOid"] == head
    try:
        url = cmd_open(root, number, body, visible=visible)
    except NeedsUiCheckError as error:
        message = (
            f"#{number}: nothing pushed: needs the agent UI check at {head[:8]} "
            "(pr-flow check/checked, then ship again)"
        )
        raise ShipStoppedError(message) from error
    if label == "merge:manual":
        settings = config.visible
        if settings is None or not settings.review_command:
            return f"{url} #{number}: no review app configured"
        return f"{url} {cmd_review(root, number)}"
    if config.no_ci:
        return f"{url} {cmd_merge(root, number, visible=visible)}"
    return f"{url} #{number}: {merge_outlook(root, number, pushed=pushed)}"


def merge_outlook(root: Path, number: int, *, pushed: bool) -> str:
    """Say how a `merge:auto` PR just shipped gets merged."""
    found = run_raw(
        ["git", "-C", str(root), "cat-file", "-e", f"origin/main:{MERGE_WORKFLOW}"]
    )
    if found.returncode != 0:
        return (
            f"won't merge by itself, origin/main has no {MERGE_WORKFLOW}: run "
            f"pr-flow upgrade, or pr-flow merge {number} once CI passes"
        )
    if pushed:
        # No new CI run starts, so nothing may trigger the merge workflow again.
        return (
            f"nothing new to push; if CI has already passed, run pr-flow merge {number}"
        )
    return "merges once CI passes"


def app_words(root: Path) -> tuple[tuple[str, ...], ...]:
    """Return the words of `app` and `review_app` before their first placeholder, as `<server> run`.

    Their leftover processes block a removal; they are found by these words.
    """
    settings = load_config(root).visible
    commands = () if settings is None else (settings.app, settings.review_app)
    words = (
        tuple(takewhile(lambda word: "{" not in word, command)) for command in commands
    )
    return tuple(entry for entry in words if entry)


def remove_worktree(root: Path, wt: Path, branch: str) -> None:
    """Remove the worktree folder, whole or half removed; delete nothing unless all checks pass."""
    prune = ["git", "-C", str(root), "worktree", "prune"]
    removal.recover_probe(wt)
    if not wt.exists(follow_symlinks=False):
        # A registration left behind would keep the branch checked out.
        run("git worktree prune", prune)
        return
    removal.refuse_linked(wt)
    intact = removal.is_worktree(wt)
    if intact:
        require_clean(wt)
    else:
        require_unchanged_leftover(root, wt, branch)
    removal.stop_processes(wt, app_words(root))
    removal.probe_free(wt)
    if not intact:
        try:
            removal.delete_tree(wt)
        except removal.RemovalError as error:
            fail("remove worktree", f"{error}; {removal.holder_text(wt)}")
        run("git worktree prune", prune)
        return
    removed = run_raw(["git", "-C", str(root), "worktree", "remove", str(wt)])
    if removed.returncode != 0:
        lines = (removed.stderr or removed.stdout).strip().splitlines()
        fail(
            "git worktree remove",
            f"{lines[-1] if lines else f'exit {removed.returncode}'}; "
            f"{removal.holder_text(wt)}",
        )


def require_unchanged_leftover(root: Path, wt: Path, branch: str) -> None:
    """Refuse to delete a half-removed worktree holding anything `branch` does not."""
    changes = removal.leftover_changes(root, wt, branch)
    if changes:
        more = (
            f" and {len(changes) - SHOWN_CHANGES} more"
            if changes[SHOWN_CHANGES:]
            else ""
        )
        fail(
            "cleanup",
            f"half-removed {wt} differs from {branch}: "
            f"{', '.join(changes[:SHOWN_CHANGES])}{more}; save what you need, delete "
            "those files and re-run cleanup",
        )


def pane_reason(error: Exception) -> str:
    """Keep command output, filenames and process details out of pane data."""
    for fragment, reason in (
        ("is dirty", "dirty worktree"),
        ("not pushed", "unpushed commits"),
        ("in use", "folder in use"),
        ("could not stop", "folder in use"),
        ("remote head changed", "remote head changed"),
        ("local head changed", "local head changed"),
        ("still checked out", "branch still checked out"),
        ("git push --delete", "remote deletion refused"),
    ):
        if fragment in str(error):
            return reason
    return "check the checkout and run pr-flow cleanup manually"


def cmd_cleanup(root: Path, number: int, merged: list[str] | None = None) -> str:
    """Claim a pane's merged PR once across hosts. Manual retries remain possible."""
    closed: list[str] = []  # reported whether or not the cleanup then succeeds
    if merged is None:
        try:
            return clean_branch(root, number, closed=closed) + "".join(closed)
        except FlowError as error:
            if not closed:
                raise
            message = f"{error}{''.join(closed)}"
            raise FlowError(message) from error
    url, sha = merged
    try:
        remote = github_repo.origin(root)
        common = github_repo.cache_path(root).parent
    except github_repo.RepoError as error:
        fail("cleanup", str(error))
    if common.resolve() != (root / ".git").resolve() or not re.fullmatch(
        rf"https://{re.escape(remote.slug)}/pull/[1-9][0-9]*", url, re.IGNORECASE
    ):
        fail("cleanup", "main checkout or origin mismatch")
    key = hashlib.sha256(f"{url}@{sha}".encode()).hexdigest()
    claim = common / f"pr-flow-cleanup-{key}"
    try:
        stream = claim.open("x", encoding="utf-8")
    except FileExistsError:
        # The other pane may already have removed the branch. Wait on the
        # claim itself and never take ownership after an interruption.
        for _ in range(80):
            if completed := claim.read_text(encoding="utf-8"):
                return completed
            time.sleep(0.1)
        return f"#{number}: cleanup pending or interrupted. Check before running pr-flow cleanup {number}"
    with stream:
        try:
            result = clean_branch(root, number, merged, closed=closed)
        except (FlowError, OSError, workflow_paths.ConflictError) as error:
            result = f"#{number}: skipped, {pane_reason(error)}. Retry with pr-flow cleanup {number}"
        result += "".join(closed)
        stream.write(result)
    return result


def verify_pane_head(wt: Path, branch: str, local: str) -> None:
    """Require the issue worktree to be at the merged commit."""
    if not wt.exists(follow_symlinks=False):
        return
    if not removal.is_worktree(wt):
        fail("cleanup", "missing issue worktree")
    git = ["git", "-C", str(wt)]
    current = run("worktree branch", [*git, "branch", "--show-current"]).strip()
    tip = run("worktree head", [*git, "rev-parse", "HEAD"]).strip()
    if current != branch or tip != local:
        fail("cleanup", "local head changed or detached")


def close_issues(root: Path, number: int, pr: dict[str, Any]) -> list[str]:
    """Close the still open issues that a PR merged into main names; return what to say.

    GitHub leaves them open after the merge workflow's merge. A failure only warns.
    """
    closed: list[str] = []
    if pr["baseRefName"] != "main":
        return closed

    def warn(what: str, error: Exception) -> None:
        emit(sys.stderr, f"#{number}: warning: {what} not closed: {error}")

    merged = f"PR #{pr['number']}"
    try:
        view = ["gh", "pr", "view", str(pr["number"])]
        out = run("gh pr view", [*view, "--json", "closingIssuesReferences"], cwd=root)
        urls = [x["url"] for x in json.loads(out)["closingIssuesReferences"]]
    except (FlowError, ValueError, KeyError, TypeError) as error:
        warn(f"issues of {merged}", error)
        return closed
    for url in urls:
        try:
            view = ["gh", "issue", "view", url, "--json", "state"]
            if json.loads(run("gh issue view", view, cwd=root))["state"] != "OPEN":
                continue
            close = ["gh", "issue", "close", url, "--reason", "completed"]
            run("gh issue close", close, cwd=root)
        except (FlowError, ValueError, KeyError, TypeError) as error:
            warn(url, error)
            continue
        closed.append(f"; closed {url}, still open after {merged} merged")
    return closed


def merged_head(root: Path, branch: str, merged: list[str] | None) -> dict[str, Any]:
    """Return the merged PR, once the local branch matches it."""
    pr = find_pr(root, branch)
    if pr["state"] != "MERGED":
        fail("cleanup", f"PR #{pr['number']} is {pr['state']}, not MERGED")
    if merged and (
        [pr["url"], pr["headRefOid"]] != merged
        or pr.get("isCrossRepository") is not False
        or pr.get("headRefName") != branch
    ):
        fail("cleanup", "merged PR changed or belongs to a fork")
    dashboard_events.pull_request(pr["url"], "pr-merged")
    local = run("git rev-parse", ["git", "-C", str(root), "rev-parse", branch]).strip()
    if local != pr["headRefOid"]:
        fail("cleanup", f"{branch} has commits that were not pushed: skipped")
    return pr


def delete_remote(root: Path, branch: str, head: str) -> None:
    """Delete the branch on origin while it is at `head`; one already gone is fine."""
    git = ["git", "-C", str(root)]
    ref = f"refs/heads/{branch}"
    heads = [*git, "ls-remote", "--heads", "origin", ref]
    if not run("git ls-remote", heads).strip():
        return
    push = [*git, "push", "origin", "--delete", branch]
    try:
        run("git push --delete", [*push, f"--force-with-lease={ref}:{head}"])
    except FlowError:
        # GitHub deletes a merged branch by itself when the repository says so.
        if run("git ls-remote", heads).strip():
            raise


def delete_branches(
    root: Path, number: int, branch: str, local: str, *, merged: bool
) -> None:
    """Delete the branch on origin, the plans and the local branch, in an order that can be repeated."""
    git = ["git", "-C", str(root)]
    ref = f"refs/heads/{branch}"
    if merged:
        trees = run("git worktree list", [*git, "worktree", "list", "--porcelain"])
        if f"branch {ref}" in trees.splitlines():
            fail("cleanup", "branch still checked out")
    if run("git rev-parse", [*git, "rev-parse", branch]).strip() != local:
        fail("cleanup", "local head changed")
    # The local branch goes last: `cleanup` and `sweep` find the issue by it, so
    # whatever fails before can be tried again.
    delete_remote(root, branch, local)
    for plan in workflow_paths.plans(root, number):
        try:
            plan.unlink(missing_ok=True)
        except OSError as error:
            fail("delete plan", f"{plan}: {error.strerror or error}")
    if merged:
        run("local head changed", [*git, "update-ref", "-d", ref, local])
    else:
        run("git branch -D", [*git, "branch", "-D", branch])


def clean_branch(
    root: Path,
    number: int,
    merged: list[str] | None = None,
    closed: list[str] | None = None,
) -> str:
    """Remove a merged issue's worktree, branches and plans; `closed` gets what to add to the result."""
    branch = find_branch(root, number)
    pr = merged_head(root, branch, merged)
    # The PR is merged, so its issues are closed even if the removal below fails.
    notes = close_issues(root, number, pr)
    if closed is not None:
        closed += notes
    local = pr["headRefOid"]
    ref = f"refs/heads/{branch}"
    remote = run(
        "git ls-remote", ["git", "-C", str(root), "ls-remote", "--heads", "origin", ref]
    ).strip()
    if remote and remote.split() != [local, ref]:
        fail("cleanup", "remote head changed since merge")
    wt = worktree_path(root, number)
    if merged:
        verify_pane_head(wt, branch, local)
    stop_app(root, number)
    try:
        remove_worktree(root, wt, branch)
    except removal.RemovalError as error:
        fail("remove worktree", str(error))
    delete_branches(root, number, branch, local, merged=bool(merged))
    run("git fetch", ["git", "-C", str(root), "fetch", "origin"])
    current = run(
        "git branch", ["git", "-C", str(root), "branch", "--show-current"]
    ).strip()
    dirty = run("git status", ["git", "-C", str(root), "status", "--porcelain"]).strip()
    if current == "main" and not dirty:
        run("git pull", ["git", "-C", str(root), "pull", "--ff-only"])
        return f"#{number}: cleaned up, main updated"
    return f"#{number}: cleaned up, main checkout not updated (not on a clean main)"


def issue_numbers(root: Path) -> list[int]:
    """Return the issues that have a worktree folder or a local issue branch."""
    numbers: set[int] = set()
    for base in workflow_paths.BASES:
        folder = root / base / "worktrees"
        if not folder.is_dir():
            continue
        names = (p.name.removesuffix(removal.REMOVING) for p in folder.iterdir())
        numbers.update(int(name) for name in names if name.isdigit())
    out = run(
        "find branches",
        [
            "git",
            "-C",
            str(root),
            "branch",
            "--list",
            "issue/*",
            "--format=%(refname:short)",
        ],
    )
    for name in out.split():
        match = re.match(r"issue/(\d+)-", name)
        if match:
            numbers.add(int(match.group(1)))
    return sorted(numbers)


def merged_ci_lines(root: Path) -> list[str]:
    """Report the CI result of the PRs merged since the last sweep, or that gh failed.

    The cutoff is kept in `SWEEP_STATE`; a PR whose run is unfinished or unread stays in the
    window, so the next sweep reports it again, and so every PR merged after it (a
    finished result may repeat until the older run completes).
    """
    state = workflow_paths.locate(root, SWEEP_STATE)
    now = datetime.now(UTC).strftime(TIMESTAMP)
    if state.is_file():
        since = state.read_text(encoding="utf-8").strip()
    else:
        first = datetime.now(UTC) - timedelta(days=FIRST_SWEEP_DAYS)
        since = first.strftime(TIMESTAMP)
    result = run_raw(
        [
            *("gh", "pr", "list", "--state", "merged", "--base", "main"),
            *("--search", f"merged:>={since}", "--limit", "50"),
            *("--json", "number,title,headRefName,mergedAt"),
        ],
        cwd=root,
    )
    if result.returncode != 0:
        errors = result.stderr.strip().splitlines() or [f"exit {result.returncode}"]
        return [f"CI of merged PRs not checked: {errors[-1]}"]
    try:
        merged = json.loads(result.stdout)
    except json.JSONDecodeError:
        return []
    if not isinstance(merged, list):
        return []
    lines: list[str] = []
    unfinished: list[str] = []
    for pr in merged:
        if not isinstance(pr, dict) or not pr.get("headRefName"):
            continue
        line = _pr_ci_line(root, pr)
        lines.append(line)
        if line.endswith((CI_RUNNING, CI_UNREAD)):
            unfinished.append(str(pr.get("mergedAt", "")))
    cutoff = min([x for x in unfinished if x], default=now)
    state.parent.mkdir(parents=True, exist_ok=True)
    state.write_text(cutoff, encoding="utf-8")
    return lines


def _pr_ci_line(root: Path, pr: dict[str, Any]) -> str:
    """Describe the latest CI run of a merged PR's branch."""
    label = f"PR #{pr.get('number')} ({pr.get('title')})"
    result = run_raw(
        [
            *("gh", "run", "list", "--branch", str(pr["headRefName"])),
            *("--limit", "1", "--json", "status,conclusion,url"),
        ],
        cwd=root,
    )
    if result.returncode != 0:
        return f"{label}: {CI_UNREAD}"
    try:
        runs = json.loads(result.stdout)
    except json.JSONDecodeError:
        runs = None
    if not isinstance(runs, list) or not runs or not isinstance(runs[0], dict):
        return f"{label}: CI run not found"
    latest = runs[0]
    if latest.get("status") != "completed":
        return f"{label}: {CI_RUNNING}"
    if latest.get("conclusion") == "success":
        return f"{label}: CI passed"
    return f"{label}: CI {latest.get('conclusion')} {latest.get('url')}"


def green_auto(pr: dict[str, Any]) -> bool:
    """Return whether an open `merge:auto` PR's checks all passed."""
    labels = label_names(pr)
    pending, failures = check_results(pr)
    return (
        "merge:auto" in labels
        and "merge:manual" not in labels
        and bool(pr.get("statusCheckRollup"))
        and not pending
        and not failures
    )


def issue_of(pr: dict[str, Any]) -> str:
    """Return the issue number of the PR's branch, for `merge`; a placeholder otherwise."""
    match = re.match(r"issue/(\d+)-", str(pr.get("headRefName", "")))
    return match.group(1) if match else "<issue>"


def open_ci_lines(root: Path) -> list[str]:
    """Include open PRs without a local worktree."""
    lines = []
    try:
        raw = run(
            "open PRs",
            [
                "gh",
                "pr",
                "list",
                "--state",
                "open",
                "--limit",
                "1000",
                "--json",
                f"url,headRefName,{CI_FIELDS}",
            ],
            cwd=root,
        )
        for pr in json.loads(raw):
            if (
                not isinstance(pr, dict)
                or pr.get("state") != "OPEN"
                or "statusCheckRollup" not in pr
            ):
                continue
            try:
                _, failures = check_results(pr)
            except FlowError as error:
                lines.append(f"{pr.get('url')} {error}")
                continue
            if failures:
                lines.append(
                    f"PR #{pr.get('number')} {pr.get('url')} CI " + ", ".join(failures)
                )
            elif green_auto(pr):
                lines.append(
                    f"PR #{pr.get('number')} {pr.get('url')} CI passed, not merged: "
                    f"run pr-flow merge {issue_of(pr)}"
                )
    except (FlowError, ValueError, TypeError) as error:
        lines.append(f"CI of open PRs not checked: {error}")
    return lines


def cmd_sweep(root: Path) -> str:
    """Clean up every issue whose PR is merged (one line per issue); then report their CI."""
    lines = []
    workflow_paths.existing(root, SWEEP_STATE)
    numbers = issue_numbers(root)
    for number in numbers:
        workflow_paths.paths(root, number)
    for number in numbers:
        if not issue_branches(root, number):
            lines.append(f"#{number}: skipped, folder without a branch")
            continue
        try:
            pr = lookup_pr(root, find_branch(root, number))
        except FlowError as error:
            lines.append(f"#{number}: skipped, {error}")
            continue
        if pr is None or pr["state"] != "MERGED":
            continue
        try:
            lines.append(cmd_cleanup(root, number))
        except FlowError as error:
            lines.append(f"#{number}: skipped, {error}")
    if not lines:
        lines.append("nothing to clean")
    lines.extend(merged_ci_lines(root))
    lines.extend(open_ci_lines(root))
    return "\n".join(lines)


def registered_issues(root: Path) -> set[Path]:
    """Identify legacy worktrees registered on the corresponding issue branch."""
    listing = run(
        "git worktree list",
        ["git", "-C", str(root), "worktree", "list", "--porcelain", "-z"],
    )
    result = set()
    for record in listing.split("\0\0"):
        fields = record.split("\0")
        path = Path(fields[0].removeprefix("worktree "))
        if path.name.isdigit() and any(
            field.startswith(f"branch refs/heads/issue/{path.name}-")
            for field in fields
        ):
            result.add(path.resolve())
    return result


def cmd_migrate(root: Path) -> str:
    """Explicitly relocate only py-flow files and registered issue worktrees."""
    trees = registered_issues(root)
    moves = workflow_paths.migration(root, trees)
    if not moves:
        return "migrate: nothing to move"
    repo_init.add_ignores(root)
    for _, target in moves:
        if target.parent.name in workflow_paths.LOCAL:
            run(
                "check local ignore",
                [
                    "git",
                    "-C",
                    str(root),
                    "check-ignore",
                    "-q",
                    target.relative_to(root).as_posix(),
                ],
            )
    for source, target in moves:
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.parent.name == "worktrees":
            run(
                "git worktree move",
                ["git", "-C", str(root), "worktree", "move", str(source), str(target)],
            )
        else:
            source.rename(target)
    return f"migrate: moved {len(moves)} items to .agents"


def cmd_profiles(root: Path, scope: str | None = None) -> str:
    """Inspect profiles or explicitly install them in the selected scope."""
    try:
        return profiles.manage(root, scope)
    except (profiles.ProfileError, OSError) as error:
        msg = f"profiles: {error}"
        raise FlowError(msg) from error


def cmd_paths(root: Path, number: int | None = None) -> str:
    """Print relative paths for skills and external agents."""
    return json.dumps(
        {
            key: path.relative_to(root).as_posix()
            for key, path in workflow_paths.paths(root, number).items()
        }
    )


def cmd_model(root: Path, role: str, host: str | None = None) -> str:
    """Print a role's tier, model and effort as JSON; null means the host's default."""
    # Claude Code sets CLAUDECODE; no variable of another host was verified.
    host = host or ("claude" if os.environ.get("CLAUDECODE") else None)
    try:
        chosen = models.resolve(
            load_config(root), role, host, Path.home() / models.USER
        )
    except models.ModelError as error:
        fail("model", str(error))
    return json.dumps(chosen)


def coding_preview(
    root: Path, remote: github_repo.Remote, issue: issue_models.Issue, host: str
) -> dict[str, Any]:
    """Bind the confirmation to the current label, plan state and overrides."""
    status = issue.status()
    ready = status == "ready"
    data = {
        "repo": f"{remote.owner}/{remote.name}",
        "host": host,
        "number": issue.number,
        "label": issue.label,
        "status": status,
        "ready": ready,
        "plan": issue_models.plan_state(root, issue.number),
        "choices": launch.choices(load_config(root), host, issue.tier),
    }
    data["key"] = issue_models.digest((remote.slug, str(root.resolve()), data))
    return data


def cmd_coding(root: Path, number: int, host: str, **options: object) -> str:
    """Preview by default. Re-read the issue and compare the key before a launch."""
    args: dict[str, Any] = dict(options)
    remote = github_repo.origin(root)
    if number <= 0 or (
        args["repo"] and args["repo"] != f"{remote.owner}/{remote.name}"
    ):
        fail("coding", "Project or issue mismatch. Refresh the pane.")
    issue = issue_models.read(remote, number)
    if args.get("background") and not args["launch"]:
        fail("coding", "--background needs --launch.")
    data = coding_preview(root, remote, issue, host)
    if args["launch"]:
        if args["expect"] != data["key"]:
            fail("coding", "Issue or settings changed. Preview again.")

        def mark_in_progress() -> str:
            try:
                set_status(root, number, "in-progress")
            except (FlowError, OSError) as error:
                return f" Status was not set: {error}"
            return ""

        return launch.dispatch(
            root,
            data
            | {
                "workflow": args["workflow"],
                "background": args["background"],
                "context": args["context"],
            },
            args["launch"],
            args["choice"],
            mark_in_progress=mark_in_progress,
        )
    return json.dumps(data)


def cmd_session(
    root: Path,
    *,
    host: str,
    repo: str,
    prompt: str,
    context: str,
    **choice: str,
) -> str:
    """Start a session without an issue, in the main checkout."""
    remote = github_repo.origin(root)
    if repo != f"{remote.owner}/{remote.name}":
        fail("session", "Project mismatch. Refresh the dashboard.")
    return launch.session(root, remote.name, host, prompt, context, **choice)


def cmd_tiers(root: Path, *, provision: bool, opened: bool, numbers: str) -> str:
    """Provision missing labels or list open issue numbers for skill-led migration."""
    remote = github_repo.origin(root)
    if provision:
        return json.dumps(
            {
                "repo": remote.slug,
                "changes": repo_init.add_labels(root, models_only=True),
            }
        )
    if opened:
        return json.dumps(issue_models.open_numbers(remote))
    return json.dumps(issue_models.rows(root, remote, numbers))


def cmd_init(root: Path) -> str:
    """Prepare the repository for the workflow; adds only what is missing."""
    try:
        return repo_init.init(root) + "\n" + repo_init.OFFERS
    except repo_init.InitError as error:
        fail("init", str(error))


def emit(stream: TextIO, text: str) -> None:
    """Write `text` and a newline as UTF-8 bytes (the Windows locale is cp1252)."""
    stream.buffer.write((text + "\n").encode("utf-8"))
    stream.buffer.flush()


def add_coding(sub: argparse._SubParsersAction) -> None:
    """Register the issue model commands."""
    coding = sub.add_parser(
        "coding", help="preview or launch an issue's coding session"
    )
    coding.add_argument("number", type=int)
    coding.add_argument("--host", choices=tuple(models.HOSTS), required=True)
    coding.add_argument("--repo")
    coding.add_argument("--launch", choices=("work", "resume", "plan"))
    coding.add_argument("--context", default="")
    coding.add_argument(
        "--workflow", choices=("skill", "prompt", "off"), default="skill"
    )
    coding.add_argument(
        "--background",
        action="store_true",
        help="with --launch: start Claude without a window; for Codex, print the thread to start",
    )
    coding.add_argument("--expect")
    coding.add_argument("--choice", type=int, default=0)
    session = sub.add_parser(
        "session",
        help="start a session without an issue or a window; for Codex, print the thread to start",
    )
    session.add_argument("--host", choices=tuple(models.HOSTS), required=True)
    session.add_argument("--repo", required=True)
    session.add_argument("--prompt", default="", help="sent as it is")
    session.add_argument("--context", default="", help="follows the prompt")
    session.add_argument("--model", default="", help="instead of the host's own")
    session.add_argument("--effort", default="", help="instead of the host's own")
    tiers = sub.add_parser(
        "tiers", help="show issue plan and tier hints or prepare migration"
    )
    tiers.add_argument("--numbers", default="")
    operation = tiers.add_mutually_exclusive_group()
    operation.add_argument("--provision", action="store_true")
    operation.add_argument("--open", dest="opened", action="store_true")


def build_parser() -> argparse.ArgumentParser:
    """Build the command line parser."""
    parser = argparse.ArgumentParser(description="Scripted PR flow for issue branches.")
    sub = parser.add_subparsers(dest="cmd", required=True)
    helps = {
        "issue": "print the issue as JSON, without the comments of outsiders",
        "start": "create the worktree and branch from origin/main, set it up and sync it",
        "test": "run the full suite in the worktree and record the head SHA",
        "check": "start the app, take the screenshots of a step file and stop the app",
        "checked": "record that the agent UI check was done at the current head",
        "status": "set the issue's GitHub status",
        "relabel": "switch the issue and its open PR to merge:manual",
        "open": "push the branch and open the labeled PR",
        "ship": "run the local tests and open the PR, for CI to merge or you to review",
        "merge": "by hand: wait for CI, squash-merge a merge:auto PR and clean up",
        "cleanup": "stop the review app, remove a merged issue's worktree, branches and plans",
        "review": "start the configured review app and print its link",
        "stop": "stop the issue's review app",
    }
    for name, text in helps.items():
        command = sub.add_parser(name, help=text)
        command.add_argument("number", type=int)
        if name == "cleanup":
            command.add_argument(
                "--merged",
                nargs=2,
                metavar=("URL", "SHA"),
                help="claim a pane cleanup once",
            )
        if name == "start":
            command.add_argument("slug", help="a few words of the title, like-this")
        if name in {"start", "open"}:
            command.add_argument(
                "--base", default="main", help="parent branch of a stacked PR"
            )
        if name in {"open", "ship"}:
            command.add_argument(
                "--body", required=True, help="file with the PR description"
            )
        if name in {"ship", "merge"}:
            command.add_argument(
                "--visible",
                action="store_true",
                help="visible change outside the UI paths: require the UI check",
            )
        if name == "status":
            command.add_argument("status", choices=tuple(STATUSES))
        if name == "check":
            command.add_argument("--steps", required=True, help="screenshot step file")
            command.add_argument(
                "--out", required=True, help="screenshot folder, outside the repo"
            )
        elif name == "checked":
            command.add_argument(
                "--note", required=True, help="what was compared, or why nothing shows"
            )
            command.add_argument(
                "--head", help="sha (7+ characters) that was looked at; must be HEAD"
            )
    phase = sub.add_parser(
        "phase", help="record or clear the local dashboard review phase"
    )
    phase.add_argument("number", type=int)
    phase.add_argument("phase", choices=sorted(dashboard_events.PHASES | {"clear"}))
    roles = sub.add_parser("profiles", help="check or install Codex roles")
    actions = roles.add_subparsers(required=True)
    actions.add_parser("check", help="inspect project and user profiles")
    install = actions.add_parser("install", help="install or refresh managed profiles")
    install.add_argument("--scope", choices=("project", "user"), required=True)
    sub.add_parser("paths", help="show resolved project or issue paths").add_argument(
        "number", nargs="?", type=int
    )
    sub.add_parser("migrate", help="move legacy workflow state to .agents")
    model = sub.add_parser("model", help="print the model and effort of a role")
    model.add_argument("role", choices=tuple(workflow_config.ROLES))
    model.add_argument(
        "--host", choices=tuple(models.HOSTS), help="default: claude inside Claude Code"
    )
    add_coding(sub)
    prefs = sub.add_parser("preferences", help="apply approved project preferences")
    prefs.add_argument("--restore-directory", action="store_true")
    prefs.add_argument("--delete-heads", action="store_true")
    updates = sub.add_parser("upgrade", help="preview project template updates")
    updates.add_argument(
        "--skip-ci", action="store_true", help="leave CI out of the preview and upgrade"
    )
    updates.add_argument("--apply", metavar="DIGEST", help="approve the exact preview")
    sub.add_parser("sweep", help="clean up every issue whose PR is merged")
    sub.add_parser("init", help="add the missing labels, .gitignore entries and config")
    return parser


def main(argv: list[str] | None = None) -> int:
    """Run the command; print the result and return the exit code."""
    options = vars(build_parser().parse_args(argv))
    commands: dict[str, Callable[..., str]] = {
        "issue": cmd_issue,
        "start": cmd_start,
        "test": cmd_test,
        "check": cmd_check,
        "checked": cmd_checked,
        "status": cmd_status,
        "phase": cmd_phase,
        "relabel": cmd_relabel,
        "open": cmd_open,
        "ship": cmd_ship,
        "merge": cmd_merge,
        "cleanup": cmd_cleanup,
        "review": cmd_review,
        "stop": cmd_stop,
        "sweep": cmd_sweep,
        "init": cmd_init,
        "preferences": repo_init.preferences,
        "upgrade": upgrade.run,
        "profiles": cmd_profiles,
        "paths": cmd_paths,
        "migrate": cmd_migrate,
        "model": cmd_model,
        "coding": cmd_coding,
        "session": cmd_session,
        "tiers": cmd_tiers,
    }
    name = options.pop("cmd")
    command = commands[name]
    try:
        # The parser's argument names are the commands' parameter names.
        root = project_root()
        if command not in {cmd_issue, cmd_status, cmd_relabel, cmd_paths}:
            workflow_paths.paths(root, options.get("number"))
        line = command(root, **options)
        if command is upgrade.run:
            line = repo_init.OFFERS + "\n" + line
    except (workflow_paths.ConflictError, OSError) as error:
        emit(sys.stderr, f"layout failed: {error}")
        return 1
    except (models.ModelError, repo_init.InitError, github_repo.RepoError) as error:
        step = "session" if name == "session" else "coding"
        emit(sys.stderr, f"{step} failed: {error}")
        return 1
    except ValueError, KeyError, TypeError, workflow_config.ConfigError:
        if command not in {cmd_coding, cmd_tiers}:
            raise
        emit(
            sys.stderr,
            "coding failed: invalid settings or incomplete issue data. Check the configuration and refresh.",
        )
        return 1
    except ShipStoppedError as stopped:
        emit(sys.stdout, str(stopped))
        return NEEDS_CHECK_EXIT
    except FlowError as error:
        emit(sys.stderr, str(error))
        return 1
    emit(sys.stdout, line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
