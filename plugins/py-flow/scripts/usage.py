"""Token usage of Claude Code or Codex sessions in this project.

Run from the project's main checkout: `py-usage [--since 2026-11-27] [--issues]`.

Reads the session transcripts under `~/.claude/projects/<project>/` (main sessions `*.jsonl`, subagents
`<session>/subagents/agent-*.jsonl` with a `.meta.json` naming the agent type). Uncached input, cache
writes, cache reads and output are listed apart: each has its own price. A message logged more than once counts once.
`--issues` groups whole issues: main sessions (`main`) and their subagents. A main session has one issue: the
number in its first `issue-work` or `issue-plan` invocation, else the one its `pr-flow` commands name most often.
A session that touched several counts fully under that one. Subagents of a session with such an invocation count
under its issue; others under the number their prompt names first (a plan path, worktree, `#<n>` or "issue <n>"),
else their session's. Anything without a number goes under `?`.

`--json` prints the per-issue totals as one object instead, whether or not `--issues` is given:
`{"v": 1, "host", "since", "issues": [{"issue", "input", "output", "agents": [{"agent", "runs", "input", "output"}]}]}`.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, TypeGuard

if TYPE_CHECKING:
    from collections.abc import Iterator

ISSUE = re.compile(
    r"plans[\\/](\d+)(?=[-.])|worktrees[\\/](\d+)|#(\d+)|issue[ /-]*(\d+)",
    re.IGNORECASE,
)
SKILL = re.compile(r"/?(?:py-flow:)?issue-(?:work|plan)")
COMMAND_NAME = re.compile(r"<command-name>(.*?)</command-name>", re.DOTALL)
COMMAND_ARGS = re.compile(r"<command-args>(.*?)</command-args>", re.DOTALL)
PR_FLOW = re.compile(r"""pr-flow(?:\.cmd)?["']?[ \t]+[a-z]+[ \t]+(\d+)\b""")


@dataclass
class Usage:
    """Summed usage of one or more transcripts."""

    runs: int = 0
    turns: int = 0
    uncached: int = 0
    cache_write: int = 0
    cache_read: int = 0
    output: int = 0

    @property
    def input(self) -> int:
        """Return all input tokens, whatever their price."""
        return self.uncached + self.cache_write + self.cache_read

    def add(self, other: Usage) -> None:
        """Add another transcript's usage."""
        self.runs += other.runs
        self.turns += other.turns
        self.uncached += other.uncached
        self.cache_write += other.cache_write
        self.cache_read += other.cache_read
        self.output += other.output


@dataclass
class Transcript:
    """One transcript's usage, model, start time, first prompt and issue."""

    usage: Usage
    model: str
    start: str
    prompt: str
    issue: str
    invoked: bool


def records(path: Path) -> Iterator[dict]:
    """Stream JSON objects, keeping malformed lines distinct from end of file."""
    try:
        with path.open(encoding="utf-8", errors="replace") as stream:
            for line in stream:
                try:
                    entry = json.loads(line)
                except ValueError, RecursionError:
                    entry = None
                yield entry if isinstance(entry, dict) else {}
    except OSError:
        return


def valid_count(value: object) -> TypeGuard[int]:
    """Check a token counter, excluding booleans."""
    return type(value) is int and 0 <= value <= sys.maxsize


def claude_counts(message: dict) -> Usage | None:
    """Read one message, allowing absent optional cache counters."""
    counts = message.get("usage")
    if not isinstance(counts, dict):
        return None
    values = (
        counts.get("input_tokens", -1),
        counts.get("cache_creation_input_tokens", 0),
        counts.get("cache_read_input_tokens", 0),
        counts.get("output_tokens", -1),
    )
    if not all(map(valid_count, values)):
        return None
    return Usage(0, 1, *values)


def command_args(content: object) -> str | None:
    """Return the arguments of a typed `issue-work` or `issue-plan` command, else None."""
    if not isinstance(content, str) or not content.lstrip().startswith("<command-"):
        return None
    name = COMMAND_NAME.search(content)
    if not name or not SKILL.fullmatch(name.group(1).strip()):
        return None
    args = COMMAND_ARGS.search(content)
    return args.group(1) if args else ""


def tool_calls(content: object) -> Iterator[tuple[str, dict]]:
    """Yield the name and input of each tool call in a message."""
    for block in content if isinstance(content, list) else ():
        if (
            isinstance(block, dict)
            and block.get("type") == "tool_use"
            and isinstance(name := block.get("name"), str)
            and isinstance(values := block.get("input"), dict)
        ):
            yield name, values


@dataclass
class Mentions:
    """The issue numbers a session's skill invocations and `pr-flow` commands name."""

    invoked: bool = False
    number: str = ""
    named: Counter[str] = field(default_factory=Counter)

    def invoke(self, args: str) -> None:
        """Note an invocation; the first one with a number decides."""
        self.invoked = True
        if not self.number and (match := re.search(r"\d+", args)):
            self.number = match.group()

    def read(self, kind: object, content: object) -> None:
        """Read one user or assistant message."""
        if kind == "user" and (args := command_args(content)) is not None:
            self.invoke(args)
        if kind != "assistant":
            return
        for name, values in tool_calls(content):
            if name == "Skill" and SKILL.fullmatch(str(values.get("skill"))):
                self.invoke(str(values.get("args", "")))
            elif isinstance(command := values.get("command"), str):
                self.named.update(PR_FLOW.findall(command))

    @property
    def issue(self) -> str:
        """Return the session's issue, or `?`. The first seen wins a tie."""
        common = self.named.most_common(1)
        return self.number or (common[0][0] if common else "?")


def read_transcript(path: Path) -> Transcript:
    """Sum the usage of every distinct assistant message in a transcript."""
    usage = Usage(runs=1)
    seen: set[str] = set()
    model, start, prompt = "", "", ""
    mentions = Mentions()
    for entry in records(path):
        if isinstance(timestamp := entry.get("timestamp"), str):
            start = start or timestamp
        message = entry.get("message")
        if not isinstance(message, dict):
            continue
        if entry.get("type") == "user" and not prompt:
            content = message.get("content")
            prompt = content if isinstance(content, str) else json.dumps(content)
        mentions.read(entry.get("type"), message.get("content"))
        identifier = message.get("id")
        if (
            entry.get("type") != "assistant"
            or not isinstance(identifier, str)
            or identifier in seen
        ):
            continue
        if counts := claude_counts(message):
            seen.add(identifier)
            if isinstance(name := message.get("model"), str):
                model = name or model
            usage.add(counts)
    return Transcript(
        usage,
        model.removeprefix("claude-"),
        start,
        prompt,
        mentions.issue,
        mentions.invoked,
    )


def issue_of(prompt: str) -> str:
    """Return the first issue number a subagent prompt names, or `?`."""
    match = ISSUE.search(prompt)
    return next((group for group in match.groups() if group), "?") if match else "?"


def subagent_issue(session: Transcript, prompt: str) -> str:
    """Return the issue a subagent run counts under."""
    if session.invoked and session.issue != "?":
        return session.issue
    named = issue_of(prompt)
    return session.issue if named == "?" else named


def claude_agent(path: Path) -> str:
    """Read the complete metadata document beside a subagent transcript."""
    try:
        with path.open(encoding="utf-8") as stream:
            meta = json.load(stream)
    except OSError, ValueError, RecursionError:
        return "?"
    name = meta.get("agentType") if isinstance(meta, dict) else None
    return name if isinstance(name, str) else "?"


def collect(
    project: Path, since: str
) -> tuple[dict[str, Usage], dict[str, dict[str, Usage]]]:
    """Return usage per agent type and model, and per issue and agent type."""
    agents: dict[str, Usage] = defaultdict(Usage)
    issues: dict[str, dict[str, Usage]] = defaultdict(lambda: defaultdict(Usage))
    for session in sorted(project.glob("*.jsonl")):
        main = read_transcript(session)
        if not main.start or main.start < since:
            continue
        if main.usage.turns:
            agents[f"main ({main.model})"].add(main.usage)
            issues[main.issue]["main"].add(main.usage)
        for meta_path in sorted(
            (project / session.stem / "subagents").glob("*.meta.json")
        ):
            path = meta_path.with_name(
                meta_path.name.removesuffix(".meta.json") + ".jsonl"
            )
            if not path.is_file():
                continue
            agent_type = claude_agent(meta_path)
            run = read_transcript(path)
            if not run.usage.turns:
                continue
            agents[f"{agent_type} ({run.model})"].add(run.usage)
            issues[subagent_issue(main, run.prompt)][agent_type].add(run.usage)
    return agents, issues


@dataclass
class Snapshot:
    """Cumulative Codex counts. Cached input is included in input."""

    session: str
    tokens: tuple[int, int | None, int] | None = None
    parent: str = ""
    agent: str = "main"
    mentions: Mentions = field(default_factory=Mentions)

    def prompt(self, text: object) -> None:
        """Prefer the first user issue over tool references."""
        if not isinstance(text, str) or text.startswith(
            ("# AGENTS.md", "<environment_context>")
        ):
            return
        match = re.search(
            r"(?:/issues/|\bissue(?:-work|-plan)?\s*#?\s*|(?<!\w)#)([1-9]\d*)\b",
            text,
            re.IGNORECASE,
        )
        if match and not self.mentions.number:
            self.mentions.number = match[1]

    def read_issue(self, kind: object, payload: dict) -> None:
        """Collect issue hints from user messages and command calls."""
        item = payload.get("type")
        if kind == "event_msg" and item == "user_message":
            self.prompt(payload.get("message"))
        elif kind == "response_item":
            content = payload.get("content")
            if (
                item == "message"
                and payload.get("role") == "user"
                and isinstance(content, list)
            ):
                for part in content:
                    if isinstance(part, dict) and part.get("type") == "input_text":
                        self.prompt(part.get("text"))
            elif item in ("function_call", "custom_tool_call"):
                command = payload.get("arguments") or payload.get("input")
                if isinstance(command, str):
                    self.mentions.named.update(PR_FLOW.findall(command))

    def identify(self, source: object) -> None:
        """Read Codex thread ancestry and role from session metadata."""
        if not isinstance(source, dict) or "subagent" not in source:
            return
        self.agent = "subagent"
        sub = source["subagent"]
        if not isinstance(sub, dict):
            return
        if sub.get("other") == "guardian":
            self.agent = "guardian"
        spawn = sub.get("thread_spawn")
        if isinstance(spawn, dict):
            parent = spawn.get("parent_thread_id")
            self.parent = parent if isinstance(parent, str) else ""
            path = spawn.get("agent_path")
            role = spawn.get("agent_role") or (
                path.split("/")[-1] if isinstance(path, str) else None
            )
            if (
                isinstance(role, str)
                and role != "main"
                and re.fullmatch(r"[\w:-]{1,64}", role)
            ):
                self.agent = role


def codex_counts(payload: dict) -> tuple[int, int | None, int] | None:
    """Ignore rate-limit updates and incomplete snapshots."""
    info = payload.get("info")
    total = info.get("total_token_usage") if isinstance(info, dict) else None
    if not isinstance(total, dict):
        return None
    incoming, cached, output = (
        total.get(key)
        for key in ("input_tokens", "cached_input_tokens", "output_tokens")
    )
    if not valid_count(incoming) or not valid_count(output):
        return None
    if cached is not None and (not valid_count(cached) or cached > incoming):
        return None
    return incoming, cached, output


def read_rollout(path: Path, root: Path, since: str) -> Snapshot | None:
    """Require one matching thread and checkout throughout a rollout."""
    entries = records(path)
    first = next(entries, {})
    meta = first.get("payload")
    if first.get("type") != "session_meta" or not isinstance(meta, dict):
        return None
    session = meta.get("id")
    start = meta.get("timestamp") or first.get("timestamp")
    if (
        not isinstance(session, str)
        or not session
        or not path.name.endswith(f"-{session}.jsonl")
        or not isinstance(start, str)
        or not start
        or start < since
        or not isinstance(meta.get("cwd"), str)
        or Path(meta["cwd"]) != root
    ):
        return None
    snapshot = Snapshot(session)
    snapshot.identify(meta.get("source"))
    for entry in entries:
        kind, payload = entry.get("type"), entry.get("payload")
        if kind == "session_meta":
            return None
        if kind == "turn_context" and (
            not isinstance(payload, dict)
            or (
                "cwd" in payload
                and (
                    not isinstance(payload["cwd"], str) or Path(payload["cwd"]) != root
                )
            )
        ):
            return None
        if (
            kind == "event_msg"
            and isinstance(payload, dict)
            and payload.get("type") == "token_count"
        ):
            snapshot.tokens = codex_counts(payload) or snapshot.tokens
        elif isinstance(payload, dict):
            snapshot.read_issue(kind, payload)
    return snapshot


def codex_sessions(folder: Path, root: Path, since: str) -> dict[str, Snapshot]:
    """Exclude ambiguous copies instead of guessing which one is current."""
    sessions: dict[str, Snapshot] = {}
    seen = set()
    for path in folder.rglob("rollout-*.jsonl"):
        if run := read_rollout(path, root, since):
            if run.session in seen:
                sessions.pop(run.session, None)
            else:
                sessions[run.session] = run
                seen.add(run.session)
    return sessions


def codex_report(sessions: dict[str, Snapshot]) -> list[str]:
    """Show raw totals without inventing cache writes or turn counts."""
    lines = ["session  input  cached (included)  output"]
    for name, run in sorted(sessions.items()):
        if run.tokens is None:
            lines.append(f"{name}  unavailable")
        else:
            incoming, cached, output = run.tokens
            lines.append(
                f"{name}  {incoming}  {cached if cached is not None else 'unavailable'}  {output}"
            )
    return lines if sessions else ["Codex usage unavailable"]


def codex_groups(sessions: dict[str, Snapshot]) -> dict[str, dict[str, Usage]]:
    """Count latest snapshots once, following parents within this checkout."""
    groups: dict[str, dict[str, Usage]] = defaultdict(lambda: defaultdict(Usage))
    for run in sessions.values():
        if run.tokens is None:
            continue
        owner = run
        seen = {run.session}
        while owner.parent in sessions and owner.parent not in seen:
            seen.add(owner.parent)
            owner = sessions[owner.parent]
        issue = owner.mentions.issue if owner.agent == "main" else "?"
        totals = groups[issue][run.agent]
        totals.runs += 1
        incoming, cached, output = run.tokens
        totals.cache_read += cached or 0
        totals.uncached += incoming - (cached or 0)
        totals.output += output
    return groups


def by_number(
    issues: dict[str, dict[str, Usage]],
) -> list[tuple[str, dict[str, Usage]]]:
    """Return the issues in number order."""
    return sorted(issues.items(), key=lambda pair: (len(pair[0]), pair[0]))


def codex_issues(sessions: dict[str, Snapshot]) -> list[str]:
    """Return a line for each issue's totals."""
    lines = []
    for issue, agents in by_number(codex_groups(sessions)):
        incoming = sum(u.input for u in agents.values())
        output = sum(u.output for u in agents.values())
        parts = "  ".join(
            f"{name} {u.runs}x {u.input}"
            for name, u in sorted(
                agents.items(), key=lambda pair: (pair[0] != "main", pair[0])
            )
        )
        lines.append(f"#{issue}  {incoming} in  {output} out  {parts}")
    return lines


def repo_root() -> Path:
    """Return the git checkout of the current folder, or the folder itself outside git."""
    try:
        done = subprocess.run(
            ["git", "rev-parse", "--show-toplevel"], capture_output=True, check=False
        )
    except OSError:
        return Path.cwd()
    top = done.stdout.decode("utf-8", errors="replace").strip()
    return Path(top) if done.returncode == 0 and top else Path.cwd()


def transcript_folder(root: Path) -> Path:
    """Return the folder of a project's transcripts.

    Claude Code names it after the project's path, every non-alphanumeric character turned into "-".
    """
    name = re.sub(r"[^A-Za-z0-9]", "-", str(root))
    return Path.home() / ".claude" / "projects" / name


def millions(tokens: int) -> str:
    """Format a token count in millions."""
    return f"{tokens / 1e6:.1f}M"


def report(
    agents: dict[str, Usage], issues: dict[str, dict[str, Usage]], *, by_issue: bool
) -> list[str]:
    """Return the report lines: the agent table, then optionally the issue table."""
    if not agents:
        return ["Claude usage unavailable"]
    header = (
        f"{'agent (model)':40} {'runs':>5} {'turns':>6} {'uncached':>9} "
        f"{'c.write':>8} {'c.read':>8} {'output':>8}"
    )
    lines = [header]
    for name, usage in sorted(agents.items(), key=lambda item: -item[1].input):
        lines.append(
            f"{name:40} {usage.runs:5} {usage.turns:6} {millions(usage.uncached):>9} "
            f"{millions(usage.cache_write):>8} {millions(usage.cache_read):>8} "
            f"{millions(usage.output):>8}"
        )
    if by_issue:
        lines.append("")
        for issue, per_agent in by_number(issues):
            total = sum(usage.input for usage in per_agent.values())
            output = sum(usage.output for usage in per_agent.values())
            parts = "  ".join(
                f"{name} {usage.runs}x {millions(usage.input)}"
                for name, usage in sorted(
                    per_agent.items(), key=lambda item: -item[1].input
                )
            )
            lines.append(
                f"#{issue:5} {millions(total):>7} in {millions(output):>6} out  {parts}"
            )
    return lines


def issue_records(issues: dict[str, dict[str, Usage]]) -> list[dict[str, object]]:
    """Return the per-issue totals as JSON objects, the main session first."""
    return [
        {
            "issue": issue,
            "input": sum(u.input for u in agents.values()),
            "output": sum(u.output for u in agents.values()),
            "agents": [
                {"agent": name, "runs": u.runs, "input": u.input, "output": u.output}
                for name, u in sorted(
                    agents.items(), key=lambda pair: (pair[0] != "main", pair[0])
                )
            ],
        }
        for issue, agents in by_number(issues)
    ]


def main(argv: list[str] | None = None) -> int:
    """Print the usage report."""
    parser = argparse.ArgumentParser(
        description=__doc__.splitlines()[0] if __doc__ else None
    )
    parser.add_argument(
        "--since", default="", help="first session start to count (ISO date)"
    )
    parser.add_argument(
        "--issues",
        action="store_true",
        help="also group main sessions and subagents by issue",
    )
    parser.add_argument(
        "--json", action="store_true", help="print the per-issue totals as JSON"
    )
    parser.add_argument("--host", choices=("claude", "codex"), default="claude")
    parser.add_argument("--project", type=Path, help="transcript folder")
    args = parser.parse_args(argv)
    root = repo_root()
    if args.host == "codex":
        home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
        sessions = codex_sessions(args.project or home / "sessions", root, args.since)
        issues = codex_groups(sessions) if args.json else {}
        lines = codex_report(sessions)
        if args.issues and (grouped := codex_issues(sessions)):
            lines.extend(["", *grouped])
    else:
        agents, issues = collect(args.project or transcript_folder(root), args.since)
        lines = report(agents, issues, by_issue=args.issues)
    if args.json:
        lines = [
            json.dumps(
                {
                    "v": 1,
                    "host": args.host,
                    "since": args.since,
                    "issues": issue_records(issues),
                }
            )
        ]
    sys.stdout.write("\n".join(lines) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
