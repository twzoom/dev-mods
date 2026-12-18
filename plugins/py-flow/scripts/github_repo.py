"""The GitHub repository behind the project's `origin` remote, and whether it has issue statuses (stdlib only).

`origin` is taken to hold the issues and pull requests. Its host may be github.com or an enterprise instance; `gh api`
is always told which (`--hostname`), as it would default to github.com. Not every instance has issue statuses: the
answer is cached in the git common dir (never committed). "Available" is kept for good, "not available" is checked
again after `RECHECK`.
"""

import json
import re
import subprocess
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

CACHE = "pr-flow-statuses.json"
RECHECK = timedelta(days=7)
# `[user@]host:path`. Two characters or more before the colon: `C:/dir` is a Windows path.
SCP = re.compile(r"(?:[^@/\\:]+@)?(?P<host>[^-@/\\:][^@/\\:]+):(?P<path>(?!//)[^\\]+)")
SSH_ALIASES = {"ssh.github.com": "github.com"}  # GitHub's SSH over port 443


class RepoError(Exception):
    """The repository can't be told or asked; the message says why."""


@dataclass(frozen=True)
class Remote:
    """A repository on a GitHub host."""

    host: str
    owner: str
    name: str

    @property
    def slug(self) -> str:
        """Return `host/owner/name`."""
        return f"{self.host}/{self.owner}/{self.name}"

    def api(self, path: str, *options: str) -> list[str]:
        """Return the `gh api` command for `path` below this repository, on its host."""
        endpoint = f"repos/{self.owner}/{self.name}/{path}"
        return ["gh", "api", "--hostname", self.host, *options, endpoint]


@dataclass(frozen=True)
class Statuses:
    """Whether the repository has issue statuses, and whether the owner was told it has none."""

    available: bool
    told: bool = False


def _run(args: list[str], cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            args,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            cwd=cwd,
            check=False,
        )
    except OSError as error:
        message = f"{args[0]}: {' '.join(str(error).split())}"
        raise RepoError(message) from error


def output(args: list[str], cwd: Path | None = None) -> str:
    """Return standard output or a concise error from a failed GitHub or Git call."""
    result = _run(args, cwd)
    if result.returncode != 0:
        lines = (result.stderr or result.stdout).strip().splitlines()
        raise RepoError(lines[-1] if lines else f"exit {result.returncode}")
    return result.stdout


def ssh_host(host: str) -> str:
    """Return the host `ssh` connects to for `host`, which may be a `~/.ssh/config` alias."""
    try:
        result = _run(["ssh", "-G", host])
    except RepoError:
        return host
    if result.returncode == 0:
        for line in result.stdout.splitlines():
            key, _, value = line.partition(" ")
            if key == "hostname" and value.strip():
                return value.strip()
    return host


def parse_remote(url: str) -> Remote:
    """Return the repository of a remote URL (HTTPS, `ssh://` or `user@host:owner/name`)."""
    host = path = ""
    ssh = False
    if "://" in url:
        parts = urlsplit(url)
        if parts.scheme in {"http", "https", "ssh"}:
            # `hostname` drops user and port: `gh api --hostname` takes neither.
            host, path = parts.hostname or "", parts.path
            ssh = parts.scheme == "ssh"
    else:
        match = SCP.fullmatch(url)
        if match:
            host, path, ssh = match["host"], match["path"], True
    owner, _, name = path.strip("/").removesuffix(".git").partition("/")
    if not host or host.startswith("-") or not owner or not name or "/" in name:
        # Without the URL itself: it may hold a token.
        message = "the origin remote is not a GitHub repository URL"
        raise RepoError(message)
    if ssh:
        host = ssh_host(host)
        host = SSH_ALIASES.get(host, host)
    return Remote(host, owner, name)


def origin(root: Path) -> Remote:
    """Return the repository of the project's `origin` remote."""
    url = output(["git", "-C", str(root), "remote", "get-url", "origin"])
    return parse_remote(url.strip())


def cache_path(root: Path) -> Path:
    """Return the cache file, in the git common dir shared by all worktrees."""
    options = ("--path-format=absolute", "--git-common-dir")
    out = output(["git", "-C", str(root), "rev-parse", *options])
    return Path(out.strip()) / CACHE


def _read_cache(path: Path, remote: Remote) -> dict[str, Any] | None:
    """Return the cached answer for `remote`, however old."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        datetime.fromisoformat(data["checked"]).astimezone(UTC)
    except OSError, ValueError, KeyError, TypeError:
        return None
    if data.get("repo") != remote.slug or not isinstance(data.get("available"), bool):
        return None
    return data


def _write_cache(path: Path, remote: Remote, statuses: Statuses, checked: str) -> None:
    data = {
        "repo": remote.slug,
        "available": statuses.available,
        "checked": checked,
        "told": statuses.told,
    }
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data), encoding="utf-8")
    except OSError as error:
        message = f"{path}: {error.strerror or error}"
        raise RepoError(message) from error


def _probe(root: Path, remote: Remote, number: int) -> bool:
    """Ask GitHub for the issue: a repository with statuses has the `status` key, maybe null."""
    out = output(remote.api(f"issues/{number}"), root)
    try:
        issue = json.loads(out)
    except ValueError as error:
        message = f"unreadable answer for issue #{number} from {remote.host}"
        raise RepoError(message) from error
    if not isinstance(issue, dict) or "number" not in issue:
        message = f"unexpected answer for issue #{number} from {remote.host}"
        raise RepoError(message)
    return "status" in issue


def statuses(root: Path, remote: Remote, number: int) -> Statuses:
    """Return whether the repository has issue statuses, asking GitHub when not cached.

    A question that fails is not cached.
    """
    path = cache_path(root)
    cached = _read_cache(path, remote)
    now = datetime.now(UTC)
    if cached is not None:
        known = Statuses(cached["available"], cached.get("told") is True)
        age = now - datetime.fromisoformat(cached["checked"]).astimezone(UTC)
        if known.available or age < RECHECK:
            return known
    told = cached is not None and cached.get("told") is True
    found = Statuses(_probe(root, remote, number), told)
    _write_cache(path, remote, found, now.isoformat())
    return found


def mark_told(root: Path, remote: Remote) -> None:
    """Remember that the owner was told the repository has no statuses."""
    path = cache_path(root)
    cached = _read_cache(path, remote)
    if cached is not None:
        known = Statuses(cached["available"], told=True)
        _write_cache(path, remote, known, cached["checked"])


def forget(root: Path) -> bool:
    """Drop the cached answer; return whether there was one."""
    path = cache_path(root)
    if not path.is_file():
        return False
    try:
        path.unlink()
    except OSError as error:
        message = f"{path}: {error.strerror or error}"
        raise RepoError(message) from error
    return True
