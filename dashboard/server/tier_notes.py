"""Compute dashboard tier hints from supplied comments and local workflow state."""

import json
import sys
from io import TextIOWrapper
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins/py-flow/scripts"))

import issue_models
import models
import workflow_config


def main() -> None:
    """Read model comments and write optional issue hints as JSON."""
    if isinstance(sys.stdin, TextIOWrapper):
        sys.stdin.reconfigure(encoding="utf-8")
    if isinstance(sys.stdout, TextIOWrapper):
        sys.stdout.reconfigure(encoding="utf-8")
    root = Path.cwd()
    configured = workflow_config.load(root).models.get("code")
    rows = {}
    for number, comments in json.load(sys.stdin).items():
        row = {
            "plan": issue_models.plan_state(root, int(number)),
            "tier": configured.tier if configured else None,
        }
        try:
            record = issue_models.history(comments)
        except models.ModelError, ValueError, TypeError, KeyError:
            record = {}
        if record:
            row.update(label=record["label"], planner=record["planner"])
        rows[number] = row
    json.dump(rows, sys.stdout)


if __name__ == "__main__":
    main()
