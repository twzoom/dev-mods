"""Compute dashboard tier hints from local workflow state."""

import json
import sys
from io import TextIOWrapper
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins/py-flow/scripts"))

import issue_models
import workflow_config


def main() -> None:
    """Read issue numbers and write optional issue hints as JSON."""
    if isinstance(sys.stdin, TextIOWrapper):
        sys.stdin.reconfigure(encoding="utf-8")
    if isinstance(sys.stdout, TextIOWrapper):
        sys.stdout.reconfigure(encoding="utf-8")
    root = Path.cwd()
    configured = workflow_config.load(root).models.get("code")
    rows = {
        number: {
            "plan": issue_models.plan_state(root, number),
            "tier": configured.tier if configured else None,
        }
        for number in json.load(sys.stdin)
    }
    json.dump(rows, sys.stdout)


if __name__ == "__main__":
    main()
