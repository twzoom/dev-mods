"""PreToolUse hook: keep the reviewer and planner agents from committing, pushing or merging.

Their instructions say they are read-only, but they have the Bash tool. This hook
blocks (exit 2) what would change history, the working tree or the pull request: every
git and `gh` command that is not known to only read, and mutating workflow commands.
Best-effort when the host supplies the agent's identity: scripts and variables evade it.
"""

import json
import re
import sys

from shell_words import nested, program, segments, strip_prefixes

READ_ONLY = {
    "py-flow:planner",
    "py_flow_planner",
    "py-flow:reviewer",
    "py_flow_reviewer",
}
# Git commands that change nothing of the project. A scratch clone is fine.
GIT_READS = {
    "annotate",
    "archive",
    "blame",
    "cat-file",
    "check-attr",
    "check-ignore",
    "check-ref-format",
    "cherry",
    "clone",
    "count-objects",
    "describe",
    "diff",
    "diff-files",
    "diff-index",
    "diff-tree",
    "fetch",
    "for-each-ref",
    "fsck",
    "grep",
    "help",
    "hash-object",
    "init",
    "log",
    "ls-files",
    "ls-remote",
    "ls-tree",
    "merge-base",
    "merge-tree",
    "name-rev",
    "range-diff",
    "rev-list",
    "rev-parse",
    "shortlog",
    "show",
    "show-branch",
    "show-ref",
    "status",
    "var",
    "verify-commit",
    "verify-tag",
    "version",
    "whatchanged",
}
# Git commands that read only with one of these words after them ("": also alone).
GIT_SUBREADS = {
    "bundle": {"list-heads", "verify"},
    "notes": {"", "list", "show"},
    "reflog": {"", "exists", "list", "show"},
    "remote": {"", "get-url", "show"},
    "sparse-checkout": {"list"},
    "stash": {"list", "show"},
    "submodule": {"", "status", "summary"},
    "worktree": {"list"},
}
LISTING = {
    "--contains",
    "--format",
    "--list",
    "--merged",
    "--no-contains",
    "--no-merged",
    "--points-at",
    "--sort",
    "-l",
}
BRANCH_LONG_WRITES = {
    "--copy",
    "--create-reflog",
    "--delete",
    "--edit-description",
    "--force",
    "--move",
    "--set-upstream-to",
    "--track",
    "--unset-upstream",
}
# Short flags of `git branch` and `git tag` that write, and of `git tag` that list.
BRANCH_WRITES, TAG_WRITES, TAG_LISTS = "dDmMcCfut", "adsfmFu", "nv"
CONFIG_READS = {
    "--get",
    "--get-all",
    "--get-regexp",
    "--get-urlmatch",
    "--list",
    "-l",
    "get",
    "list",
}
# Git's own options that take a separate value.
GIT_VALUE_OPTIONS = {"-C", "-c", "--git-dir", "--work-tree", "--namespace"}
GH_READS = {
    "checks",
    "diff",
    "download",
    "field-list",
    "get",
    "item-list",
    "list",
    "ls",
    "status",
    "verify",
    "view",
    "watch",
}
GH_VALUE_OPTIONS = {"-R", "--repo", "--hostname"}
API_FIELDS = ("-f", "-F", "--field", "--raw-field", "--input")
MESSAGE = (
    "Blocked: '{what}'. Planners and reviewers are read-only: they never commit, push, "
    "merge, change the working tree through git, or change an issue or PR. "
    "Write what should change in your plan or review file."
)


def _skip_options(args: list[str], with_value: set[str]) -> list[str]:
    i = 0
    while i < len(args) and args[i].startswith("-"):
        i += 2 if args[i] in with_value else 1
    return args[i:]


def _lists_only(sub: str, args: list[str]) -> bool:
    """Whether `git branch` or `git tag` only lists."""
    writes = BRANCH_WRITES if sub == "branch" else TAG_WRITES
    long = {arg.partition("=")[0] for arg in args if arg.startswith("--")}
    short = "".join(arg[1:] for arg in args if re.fullmatch("-[a-zA-Z]+[0-9]*", arg))
    if set(short) & set(writes) or long & BRANCH_LONG_WRITES:
        return False
    listing = long & LISTING or "l" in short
    if sub == "tag":
        listing = listing or set(short) & set(TAG_LISTS)
    return bool(listing) or all(arg.startswith("-") for arg in args)


def _git_reads(sub: str, args: list[str]) -> bool:
    words = [arg for arg in args if not arg.startswith("-")]
    first = words[0] if words else ""
    if sub in GIT_SUBREADS:
        return first in GIT_SUBREADS[sub]
    if sub in {"branch", "tag"}:
        return _lists_only(sub, args)
    flags = set(args)
    special = {
        "apply": flags & {"--check", "--stat", "--numstat"} and "--apply" not in flags,
        "config": flags & CONFIG_READS or (len(args) == 1 and words),
        "format-patch": "--stdout" in flags,
        "symbolic-ref": len(words) == 1 and not flags & {"-d", "--delete"},
    }
    return bool(special.get(sub, sub in GIT_READS or not sub))


def _api_reads(args: list[str]) -> bool:
    """Whether `gh api` only reads: a GET, or a GraphQL query without a mutation."""
    if "graphql" in args:
        return not any("mutation" in arg for arg in args)
    for i, arg in enumerate(args):
        method = None
        if arg in {"-X", "--method"}:
            method = "".join(args[i + 1 : i + 2])
        elif arg.startswith("--method="):
            method = arg.partition("=")[2]
        elif arg.startswith("-X"):
            method = arg[2:].removeprefix("=")
        if method is not None:
            return method.upper() in {"GET", "HEAD"}
    return not any(arg.startswith(API_FIELDS) for arg in args)


def _blocked_gh(args: list[str]) -> str | None:
    args = _skip_options(args, GH_VALUE_OPTIONS)
    if not args or args[0] in {"help", "search", "status", "version"}:
        return None
    if args[0] == "api":
        return None if _api_reads(args[1:]) else "gh api"
    rest = _skip_options(args[1:], GH_VALUE_OPTIONS)
    if not rest or rest[0] in GH_READS:
        return None
    return f"gh {args[0]} {rest[0]}"


def _blocked_segment(tokens: list[str]) -> str | None:
    tokens = strip_prefixes(tokens)
    if not tokens:
        return None
    name = program(tokens[0]).removesuffix(".cmd")
    args = tokens[1:]
    what = None
    if name == "git":
        sub, *rest = _skip_options(args, GIT_VALUE_OPTIONS) or [""]
        what = None if _git_reads(sub, rest) else f"git {sub}"
    elif name == "gh":
        what = _blocked_gh(args)
    elif name == "py-check" and "--no-fix" not in args:
        what = "py-check without --no-fix"
    elif (
        name == "pr-flow" and args and args[0] not in {"paths", "issue", "-h", "--help"}
    ):
        what = f"pr-flow {args[0]}"
    elif (inner := nested(tokens)) is not None:
        return blocked(inner)
    return what and MESSAGE.format(what=what)


def blocked(command: str) -> str | None:
    """Return a block message when the command changes history, an issue or a PR."""
    messages = (_blocked_segment(segment) for segment in segments(command)[0])
    return next((message for message in messages if message), None)


def main() -> int:
    """Read the PreToolUse payload from stdin; exit 2 (block) with a message."""
    # Explicit UTF-8: sys.stdin/stderr use the locale (cp1252 on Windows).
    data = json.loads(sys.stdin.buffer.read().decode("utf-8", errors="replace"))
    if data.get("agent_type") not in READ_ONLY:
        return 0
    message = blocked((data.get("tool_input") or {}).get("command", ""))
    if message:
        sys.stderr.buffer.write((message + "\n").encode("utf-8"))
        sys.stderr.buffer.flush()
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
