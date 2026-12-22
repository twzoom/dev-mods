"""Exercise the dashboard's local tier hint process without GitHub."""

import json
import subprocess
import sys
from pathlib import Path


def test_local_plan_state(tmp_path: Path) -> None:
    script = Path(__file__).resolve().parents[1] / "server/tier_notes.py"

    def read() -> dict:
        result = subprocess.run(
            [sys.executable, str(script)],
            cwd=tmp_path,
            input="[1, 2]",
            capture_output=True,
            encoding="utf-8",
            check=True,
        )
        return json.loads(result.stdout)

    assert read() == {
        "1": {"plan": "", "tier": None},
        "2": {"plan": "", "tier": None},
    }
    plans = tmp_path / ".agents/plans"
    plans.mkdir(parents=True)
    (plans / "1.md").write_text("Status: approved at abc\n", encoding="utf-8")
    assert read()["1"]["plan"] == "approved"
    (tmp_path / ".agents/worktrees/1").mkdir(parents=True)
    assert read()["1"]["plan"] == "resume"
