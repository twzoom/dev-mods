"""Exercise the dashboard's local tier hint process without GitHub."""

import json
import subprocess
import sys
from pathlib import Path


def test_model_comments_and_local_plan_state(tmp_path: Path) -> None:
    script = Path(__file__).resolve().parents[1] / "server/tier_notes.py"
    record = {
        "label": "model:balanced+plan",
        "auto": True,
        "planner": True,
        "event": 1,
        "digest": "d",
    }
    comment = {
        "id": 1,
        "author_association": "OWNER",
        "body": f"<!-- py-flow:model:v1 {json.dumps(record)} -->",
    }
    comments = {
        "1": [comment],
        "2": [{**comment, "author_association": "NONE"}],
        "3": [{**comment, "body": "<!-- py-flow:model:v1 {} -->"}],
    }

    def read() -> dict:
        result = subprocess.run(
            [sys.executable, str(script)],
            cwd=tmp_path,
            input=json.dumps(comments),
            capture_output=True,
            encoding="utf-8",
            check=True,
        )
        return json.loads(result.stdout)

    rows = read()
    assert rows["1"] == {
        "label": "model:balanced+plan",
        "planner": True,
        "plan": "",
        "tier": None,
    }
    assert rows["2"] == rows["3"] == {"plan": "", "tier": None}
    plans = tmp_path / ".agents/plans"
    plans.mkdir(parents=True)
    (plans / "1.md").write_text("Status: approved at abc\n", encoding="utf-8")
    assert read()["1"]["plan"] == "approved"
    (tmp_path / ".agents/worktrees/1").mkdir(parents=True)
    assert read()["1"]["plan"] == "resume"
