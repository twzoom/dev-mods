"""Safe removal of issue worktrees for `pr-flow` (stdlib only).

A removal that fails partway (a live process on Windows) leaves a folder without its `.git` file; git run inside it
silently works on the main checkout. So whether a folder is a worktree is decided from the filesystem alone
(`is_worktree`), a leftover is compared with its branch under a temporary index (`leftover_changes`), and the
processes run from a folder are stopped (`stop_processes`) and the folder proven free (`probe_free`) before anything
is deleted.

Windows refuses to rename a folder while a process has its current folder in it or a file open in it, but not while
only an executable inside it is running: both checks are needed. A DLL in the folder loaded by an outside process
passes both; deleting then fails naming the file, and the next run recovers.
"""

import contextlib
import ctypes
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

REMOVING = ".removing"  # the name the probe renames a folder to, and back
LIST_TIMEOUT = 60  # seconds for the process listing
STOP_ATTEMPTS = 10
PROBE_ATTEMPTS = 5
POLL = 1  # seconds between attempts
QUERY_LIMITED = 0x1000  # the right to ask Windows for a process's times
SHOWN_COMMAND = 120  # characters of a command line in a message
GIT_META = (".gitignore", ".gitattributes")
REMEDY = (
    "a shell or Claude session may sit in it (`/cd` to the main checkout, turn off "
    "filetree's Follow work), or an editor or terminal has a file open there; close "
    "it and re-run cleanup"
)
LIST_SCRIPT = (
    "$ErrorActionPreference = 'Stop'; "
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
    "ConvertTo-Json -Compress @(Get-CimInstance Win32_Process | ForEach-Object { "
    "[pscustomobject]@{ pid = $_.ProcessId; parent = $_.ParentProcessId; "
    "created = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().Ticks } "
    "else { 0 }); exe = $_.ExecutablePath; command = $_.CommandLine } })"
)
TOKEN = re.compile(r'(?:"[^"]*"|[^\s"])+')


class RemovalError(Exception):
    """A worktree cannot be removed safely; the message says why."""


@dataclass(frozen=True)
class Process:
    """A running process, as far as the system tells."""

    pid: int
    parent: int
    created: int  # sortable creation time; with the pid it names one process
    exe: str
    command: str


def is_worktree(wt: Path) -> bool:
    """Return whether `wt` has a `.git` file pointing at an existing git dir."""
    try:
        text = (wt / ".git").read_text(encoding="utf-8").strip()
    except OSError, UnicodeError:
        return False
    if not text.startswith("gitdir:"):
        return False
    return (wt / text.removeprefix("gitdir:").strip()).is_dir()


def _is_link(path: Path) -> bool:
    return path.is_symlink() or path.is_junction()


def refuse_linked(wt: Path) -> None:
    """Refuse a worktree folder reached through a symlink or junction."""
    for path in (wt.parent.parent, wt.parent, wt):
        if _is_link(path):
            message = f"{path} is a link or junction: not deleting through it"
            raise RemovalError(message)


def _git(root: Path, wt: Path, index: Path, *args: str) -> str:
    """Run git on the folder `wt` with the main repository and a temporary index."""
    command = [
        *("git", "-C", str(wt), "-c", "core.longpaths=true"),
        f"--git-dir={root / '.git'}",
        f"--work-tree={wt}",
        *args,
    ]
    result = subprocess.run(
        command,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env={**os.environ, "GIT_INDEX_FILE": str(index)},
        check=False,
    )
    if result.returncode != 0:
        lines = (result.stderr or result.stdout).strip().splitlines()
        message = f"git {args[0]} on {wt}: {lines[-1] if lines else result.returncode}"
        raise RemovalError(message)
    return result.stdout


def _restorable(wt: Path, relative: str) -> bool:
    """Return whether a tracked file is missing and can be written without leaving `wt`."""
    target = wt / relative
    inside = [wt / parent for parent in Path(relative).parents]
    return not target.exists(follow_symlinks=False) and not any(map(_is_link, inside))


def leftover_changes(root: Path, wt: Path, branch: str) -> list[str]:
    """Return the files of a half-removed worktree that differ from `branch`.

    Missing files are expected. Changed files read `M <path>`, new files that are not
    ignored `? <path>`. The missing `.gitignore` and `.gitattributes` files are written
    back first: without them ignored folders would show as new.
    """
    with tempfile.TemporaryDirectory() as tmp:
        index = Path(tmp) / "index"
        _git(root, wt, index, "read-tree", branch)
        tracked = _git(root, wt, index, "ls-files", "-z").split("\0")
        meta = [
            path
            for path in tracked
            if Path(path).name in GIT_META and _restorable(wt, path)
        ]
        if meta:
            _git(root, wt, index, "checkout-index", "--", *meta)
        # --ignore-missing: without it every deleted file makes git exit 1.
        _git(root, wt, index, "update-index", "-q", "--ignore-missing", "--refresh")
        diff = _git(
            root, wt, index, "diff-files", "--name-status", "--no-renames", "-z"
        )
        new = _git(root, wt, index, "ls-files", "--others", "--exclude-standard", "-z")
    fields = diff.split("\0")
    pairs = zip(fields[::2], fields[1::2], strict=False)
    changed = [f"{status} {path}" for status, path in pairs if status != "D"]
    return changed + [f"? {path}" for path in new.split("\0") if path]


def _long(path: Path) -> str:
    """Return the path in the form Windows accepts beyond 260 characters."""
    if sys.platform != "win32":
        return str(path)
    return f"\\\\?\\{path.absolute()}"


def _retry_writable(
    function: Callable[..., object], path: str, error: BaseException
) -> None:
    """`rmtree` error handler: clear the read-only bit of a real file and try once more."""
    if isinstance(error, FileNotFoundError):
        return
    if function not in {os.unlink, os.rmdir} or _is_link(Path(path)):
        raise error
    with contextlib.suppress(OSError):
        Path(path).chmod(Path(path).stat().st_mode | stat.S_IWRITE)
    function(path)


def delete_tree(wt: Path) -> None:
    """Delete a folder; links and junctions inside it are removed, never entered."""
    refuse_linked(wt)
    try:
        shutil.rmtree(_long(wt), onexc=_retry_writable)
    except OSError as error:
        name = str(error.filename or wt).removeprefix("\\\\?\\")
        message = f"could not delete {name}: {error.strerror or error}"
        raise RemovalError(message) from error


def _listing() -> str:
    """Return the process listing as JSON; raise ValueError when PowerShell fails."""
    result = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", LIST_SCRIPT],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=LIST_TIMEOUT,
        check=False,
    )
    if result.returncode != 0:
        lines = result.stderr.strip().splitlines()
        raise ValueError(lines[0] if lines else f"exit {result.returncode}")
    return result.stdout


def list_processes() -> list[Process]:
    """Return the running processes (Windows only: elsewhere files in use can be deleted)."""
    if sys.platform != "win32":
        return []
    try:
        return [
            Process(
                int(item["pid"]),
                int(item["parent"]),
                int(item["created"]),
                item["exe"] or "",
                item["command"] or "",
            )
            for item in json.loads(_listing().lstrip("\ufeff"))
        ]
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as e:
        message = f"could not list processes: {' '.join(str(e).split())}"
        raise RemovalError(message) from e


def started(pid: int) -> str:
    """Return when the process began, or "" when it is gone; with the pid it names one process."""
    if sys.platform == "win32":
        kernel = ctypes.WinDLL("kernel32")
        kernel.OpenProcess.restype = ctypes.c_void_p
        handle = kernel.OpenProcess(QUERY_LIMITED, 0, pid)
        if not handle:
            return ""
        # Creation, exit, kernel and user time.
        times = [ctypes.c_ulonglong() for _ in range(4)]
        try:
            pointers = [ctypes.byref(value) for value in times]
            known = kernel.GetProcessTimes(ctypes.c_void_p(handle), *pointers)
        finally:
            kernel.CloseHandle(ctypes.c_void_p(handle))
        return str(times[0].value) if known else ""
    result = subprocess.run(
        ["ps", "-o", "lstart=", "-p", str(pid)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env={**os.environ, "LC_ALL": "C", "TZ": "UTC"},
        check=False,
    )
    return result.stdout.strip()


def _norm(path: str) -> str:
    """Compare paths regardless of case, slashes and a trailing separator."""
    return path.replace("\\", "/").lower().rstrip("/")


def _name(path: str) -> str:
    return _norm(path).rsplit("/", 1)[-1].removesuffix(".exe")


def _runs_app(tokens: list[str], folder: str, app: Sequence[str]) -> bool:
    """Return whether the words of `app` appear, directly followed by a path in `folder`."""
    if not app:
        return False
    wanted = [_name(app[0]), *app[1:]]
    for start in range(len(tokens) - len(wanted)):
        words = [_name(tokens[start]), *tokens[start + 1 : start + len(wanted)]]
        if words == wanted:
            following = _norm(tokens[start + len(wanted)])
            if following == folder or following.startswith(folder + "/"):
                return True
    return False


def _runs_from(process: Process, folder: str, apps: Sequence[Sequence[str]]) -> bool:
    """Return whether the process runs from `folder`.

    It does when its executable is inside, when it is uv working on the folder, or when it
    runs one of the apps (`apps`: their leading words) on a path inside, as `<server> run <path>`.
    """
    tokens = [token.replace('"', "") for token in TOKEN.findall(process.command)]
    prefix = folder + "/"
    if _norm(process.exe).startswith(prefix):
        return True
    if not tokens:
        return False
    # argv[0]: the base interpreter behind a venv python lies outside the folder.
    if _norm(tokens[0]).startswith(prefix):
        return True
    if "uv" in {_name(tokens[0]), _name(process.exe)}:
        options = ("--directory", "--project")
        for token, following in zip(tokens, [*tokens[1:], ""], strict=True):
            option, equals, value = token.partition("=")
            if option in options and _norm(value if equals else following) == folder:
                return True
    return any(_runs_app(tokens, folder, app) for app in apps)


def _own_pids(processes: list[Process]) -> set[int]:
    """Return this process and its ancestors."""
    by_pid = {process.pid: process for process in processes}
    own = {os.getpid()}
    current = by_pid.get(os.getpid())
    while current is not None:
        parent = by_pid.get(current.parent)
        # A parent created after its child is a new process with a reused pid.
        if parent is None or parent.pid in own or parent.created > current.created:
            break
        own.add(parent.pid)
        current = parent
    return own


def worktree_processes(
    processes: list[Process], wt: Path, apps: Sequence[Sequence[str]] = ()
) -> list[Process]:
    """Return the processes run from `wt` and their descendants, never this one's line.

    `apps` holds the leading words of each app (`_runs_from`).
    """
    folder = _norm(str(wt))
    own = _own_pids(processes)
    others = [process for process in processes if process.pid not in own]
    found = {p.pid: p for p in others if _runs_from(p, folder, apps)}
    queue = list(found.values())
    while queue:
        parent = queue.pop()
        for child in others:
            if (
                child.parent == parent.pid
                and child.pid not in found
                and child.created >= parent.created
            ):
                found[child.pid] = child
                queue.append(child)
    return [process for process in processes if process.pid in found]


def describe(processes: list[Process]) -> str:
    """Name processes by pid and (shortened) command line."""
    texts = []
    for process in processes:
        command = " ".join((process.command or process.exe or "?").split())
        if len(command) > SHOWN_COMMAND:
            command = command[:SHOWN_COMMAND] + "..."
        texts.append(f"pid {process.pid} ({command})")
    return ", ".join(texts)


def holder_text(wt: Path) -> str:
    """Say what may hold `wt`: processes mentioning it, and what to do."""
    try:
        processes = list_processes()
    except RemovalError:
        return REMEDY
    pattern = re.compile(re.escape(_norm(str(wt))) + r"""(?=$|[/"'\s])""")
    own = _own_pids(processes)
    suspects = [
        p for p in processes if p.pid not in own and pattern.search(_norm(p.command))
    ]
    if not suspects:
        return REMEDY
    return f"likely held by {describe(suspects)}; {REMEDY}"


def _kill(pid: int) -> None:
    subprocess.run(
        ["taskkill", "/PID", str(pid), "/F"], capture_output=True, check=False
    )


def stop_processes(wt: Path, apps: Sequence[Sequence[str]] = ()) -> None:
    """Stop the processes run from `wt` (see `worktree_processes`) and wait until they are gone."""
    # Keyed by pid and creation time: a descendant stays tracked after its parent
    # is gone, and a reused pid is never killed.
    tracked: set[tuple[int, int]] = set()
    for attempt in range(STOP_ATTEMPTS + 1):
        processes = list_processes()
        found = worktree_processes(processes, wt, apps)
        tracked |= {(p.pid, p.created) for p in found}
        alive = [p for p in processes if (p.pid, p.created) in tracked]
        if not alive:
            return
        if attempt == STOP_ATTEMPTS:
            message = f"could not stop {describe(alive)}; nothing was deleted"
            raise RemovalError(message)
        for process in alive:
            _kill(process.pid)
        time.sleep(POLL)


def _removing(wt: Path) -> Path:
    return wt.with_name(wt.name + REMOVING)


def _rename(source: Path, target: Path) -> OSError | None:
    """Rename with a few attempts; return the last error when none worked."""
    last = None
    for attempt in range(PROBE_ATTEMPTS):
        if attempt:
            time.sleep(POLL)
        try:
            source.rename(target)
        except OSError as error:
            last = error
        else:
            return None
    return last


def recover_probe(wt: Path) -> None:
    """Give a folder an interrupted probe left under the other name its name back."""
    moved = _removing(wt)
    if not moved.exists(follow_symlinks=False):
        return
    if wt.exists(follow_symlinks=False):
        message = f"both {wt} and {moved} exist: check {moved} and delete it"
        raise RemovalError(message)
    error = _rename(moved, wt)
    if error is not None:
        message = f"could not rename {moved} back: {error.strerror}; {REMEDY}"
        raise RemovalError(message)


def probe_free(wt: Path) -> None:
    """Fail, leaving `wt` whole, when a process has its current folder or a file in it."""
    try:
        error = _rename(wt, _removing(wt))
    finally:
        recover_probe(wt)
    if error is not None:
        message = (
            f"{wt} is in use ({error.strerror}), nothing was deleted: {holder_text(wt)}"
        )
        raise RemovalError(message)
