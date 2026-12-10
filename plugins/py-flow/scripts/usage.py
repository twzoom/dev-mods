"""Token usage of past Claude Code sessions in this project, per agent type and per issue.

Run from the project's main checkout: `py-usage [--since 2026-11-27] [--issues]`.

Reads the session transcripts under `~/.claude/projects/<project>/` (main sessions `*.jsonl`, subagents
`<session>/subagents/agent-*.jsonl` with a `.meta.json` naming the agent type). Uncached input, cache
writes, cache reads and output are listed apart: each has its own price. A message logged more than once counts once.
`--issues` groups subagent runs by the issue number found first in their prompt (a plan path, worktree,
`#<n>` or "issue <n>"); runs without one go under `?`.
"""

import argparse
import json
import re
import subprocess
import sys
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

ISSUE = re.compile(
    r"plans[\\/](\d+)-|worktrees[\\/](\d+)|#(\d+)|issue[ /-]*(\d+)", re.IGNORECASE
)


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
    """One transcript's usage, model, start time and first prompt."""

    usage: Usage
    model: str
    start: str
    prompt: str


def read_transcript(path: Path) -> Transcript:
    """Sum the usage of every distinct assistant message in a transcript."""
    usage = Usage(runs=1)
    seen: set[str] = set()
    model, start, prompt = "", "", ""
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        start = start or entry.get("timestamp", "")
        message = entry.get("message")
        if not isinstance(message, dict):
            continue
        if entry.get("type") == "user" and not prompt:
            content = message.get("content")
            prompt = content if isinstance(content, str) else json.dumps(content)
        counts = message.get("usage")
        if entry.get("type") != "assistant" or not counts or message.get("id") in seen:
            continue
        seen.add(message.get("id", ""))
        model = message.get("model") or model
        usage.turns += 1
        usage.uncached += counts.get("input_tokens") or 0
        usage.cache_write += counts.get("cache_creation_input_tokens") or 0
        usage.cache_read += counts.get("cache_read_input_tokens") or 0
        usage.output += counts.get("output_tokens") or 0
    return Transcript(usage, model.removeprefix("claude-"), start, prompt)


def issue_of(prompt: str) -> str:
    """Return the first issue number a subagent prompt names, or `?`."""
    match = ISSUE.search(prompt)
    return next((group for group in match.groups() if group), "?") if match else "?"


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
        agents[f"main ({main.model})"].add(main.usage)
        for meta_path in sorted(
            (project / session.stem / "subagents").glob("*.meta.json")
        ):
            path = meta_path.with_name(
                meta_path.name.removesuffix(".meta.json") + ".jsonl"
            )
            if not path.is_file():
                continue
            agent_type = json.loads(meta_path.read_text(encoding="utf-8")).get(
                "agentType", "?"
            )
            run = read_transcript(path)
            agents[f"{agent_type} ({run.model})"].add(run.usage)
            issues[issue_of(run.prompt)][agent_type].add(run.usage)
    return agents, issues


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
        for issue, per_agent in sorted(
            issues.items(), key=lambda item: (len(item[0]), item[0])
        ):
            total = sum(usage.input for usage in per_agent.values())
            parts = "  ".join(
                f"{name} {usage.runs}x {millions(usage.input)}"
                for name, usage in sorted(
                    per_agent.items(), key=lambda item: -item[1].input
                )
            )
            lines.append(f"#{issue:5} {millions(total):>7}  {parts}")
    return lines


def main(argv: list[str] | None = None) -> int:
    """Print the usage report."""
    parser = argparse.ArgumentParser(
        description=__doc__.splitlines()[0] if __doc__ else None
    )
    parser.add_argument(
        "--since", default="", help="first session start to count (ISO date)"
    )
    parser.add_argument(
        "--issues", action="store_true", help="also group subagent runs by issue"
    )
    parser.add_argument("--project", type=Path, help="transcript folder")
    args = parser.parse_args(argv)
    project = args.project or transcript_folder(repo_root())
    agents, issues = collect(project, args.since)
    sys.stdout.write("\n".join(report(agents, issues, by_issue=args.issues)) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
