"""The skills, agents and templates are project-independent."""

import json
import re
import tomllib
from pathlib import Path

import pytest

PLUGIN = Path(__file__).parents[1]
TEXTS = sorted(
    path.relative_to(PLUGIN).as_posix()
    for folder in ("skills", "agents", "templates")
    for path in (PLUGIN / folder).rglob("*")
    if path.is_file()
)
ISSUE_WORK = "skills/issue-work/SKILL.md"
ISSUE_PLAN = "skills/issue-plan/SKILL.md"
PLAN = "skills/issue-work/plan.md"
ISSUE_CREATION = "skills/issue-creation/SKILL.md"
PR_CREATION = "skills/pr-creation/SKILL.md"
INIT = "skills/init/SKILL.md"
REVIEWER = "agents/reviewer.md"
PLANNER = "agents/planner.md"
WORKFLOW_SKILLS = (ISSUE_WORK, ISSUE_PLAN, ISSUE_CREATION, PR_CREATION)
# What only one project would say: the sample project's names, its layout and an account.
PROJECT_WORDS = (
    "sample_app",
    "sample-app",
    "sample data",
    "data/items",
    "copy_data",
    "screenshots.py",
    "webserver",
    "spec.md",
    "docs/",
    "src/",
    "domain/",
    "fixture",
    "icon",
    "pdf",
    "all-extras",
    "twzoom",
)
# Which sections of `workflow.md` each file sends its reader to.
REFERENCES = {
    ISSUE_WORK: {
        "Spec",
        "Plan review",
        "Code review",
        "Worktree",
        "Privacy",
        "Reviewer",
    },
    # It follows issue-work's planning steps, by file.
    ISSUE_PLAN: {"Reviewer"},
    ISSUE_CREATION: {"Issues", "Privacy"},
    "skills/issue-creation/bug.md": {"Issues"},
    "skills/issue-creation/feature.md": {"Spec"},
    PR_CREATION: {"Agent check", "Stacked PR", "Privacy", "Reviewer"},
    REVIEWER: {"Spec", "Review checks", "Privacy"},
    PLANNER: {"Spec"},
}
# Generic uses of listed words: uv's `--all-extras` and the src layout.
ALLOWED = {
    # `docs/` is where the docs-only step looks for pictures, a common layout.
    "templates/ci.yml": {"all-extras", "docs/"},
    "scripts/workflow.starter.toml": {"all-extras", "src/"},
}
REFERENCE = re.compile(r'(?:workflow\.md|<rules>)`\s+"([^"]+)"')
TEMPLATE_PATH = re.compile(
    r"(?:<templates>|\$\{CLAUDE_(?:SKILL_DIR|PLUGIN_ROOT)\})/[\w./-]+"
)


def _read(name: str) -> str:
    return (PLUGIN / name).read_text(encoding="utf-8")


def _flat(text: str) -> str:
    return " ".join(text.split())


def test_the_texts_are_found() -> None:
    assert {*REFERENCES, INIT, "agents/researcher.md", "templates/ci.yml"} <= set(TEXTS)


@pytest.mark.parametrize("name", TEXTS)
def test_no_project_words(name: str) -> None:
    text = _flat(_read(name)).lower()
    found = {word for word in PROJECT_WORDS if word in text}

    assert found <= ALLOWED.get(name, set())


def test_init_reads_the_ci_option() -> None:
    option = json.loads(_read(".claude-plugin/plugin.json"))["userConfig"]["ci"]

    assert option["type"] == "boolean"
    # Init behaves as before until the option is turned off.
    assert option["default"] is True
    assert "${user_config.ci}" in _read(INIT)


def test_the_starter_config_names_no_project() -> None:
    test_no_project_words("scripts/workflow.starter.toml")


@pytest.mark.parametrize("name", [*WORKFLOW_SKILLS, PLANNER, REVIEWER])
def test_reads_workflow_md(name: str) -> None:
    assert "pr-flow paths" in _read(name)
    assert "AGENTS.md" in _read(name)
    assert "`<rules>`, the project's own rules" in _flat(_read(name))


@pytest.mark.parametrize("name", [text for text in TEXTS if text != INIT])
def test_referenced_sections(name: str) -> None:
    assert set(REFERENCE.findall(_read(name))) == REFERENCES.get(name, set())


def test_template_workflow_md_has_every_referenced_section() -> None:
    sections = re.findall(r"^## (.+)$", _read("templates/workflow.md"), re.MULTILINE)

    assert set().union(*REFERENCES.values()) <= {x.strip() for x in sections}


@pytest.mark.parametrize("name", WORKFLOW_SKILLS)
def test_skills_allow_the_plugin_commands(name: str) -> None:
    frontmatter = _read(name).split("---")[1]

    assert "allowed-tools: Bash(pr-flow *), Bash(py-check *)" in frontmatter


@pytest.mark.parametrize("name", [x for x in TEXTS if x.endswith("/SKILL.md")])
def test_skill_name_is_its_folder(name: str) -> None:
    assert f"\nname: {Path(name).parent.name}\n" in _read(name)


@pytest.mark.parametrize("name", TEXTS)
def test_commands_and_names_are_the_plugin_ones(name: str) -> None:
    text = _read(name)

    assert (
        re.findall(r"pr_flow|py_check|scripts/check\.py|uv run [^`\n]*\.claude/", text)
        == []
    )
    # Skills and agent types need their namespace.
    assert (
        re.findall(
            r"`/(?:issue-work|issue-plan|issue-creation|pr-creation|init)\b", text
        )
        == []
    )
    assert "A fresh `reviewer`" not in _flat(text)


@pytest.mark.parametrize("name", [x for x in TEXTS if x.startswith("skills/")])
def test_referenced_files_exist(name: str) -> None:
    folders = {
        "<templates>": PLUGIN / "templates",
        "${CLAUDE_PLUGIN_ROOT}": PLUGIN,
        "${CLAUDE_SKILL_DIR}": (PLUGIN / name).parent,
    }
    for path in TEMPLATE_PATH.findall(_read(name)):
        head, _, tail = path.partition("/")

        assert (folders[head] / tail.rstrip(".")).exists(), path


@pytest.mark.parametrize("name", [ISSUE_WORK, REVIEWER])
def test_the_whole_issue_is_read(name: str) -> None:
    # Not `gh issue view`: it shows outsiders' comments like the owner's.
    assert "`pr-flow issue <n>`" in _flat(_read(name))


@pytest.mark.parametrize("name", TEXTS)
def test_no_text_reads_only_the_comments(name: str) -> None:
    assert "gh issue view <n> --comments" not in _flat(_read(name))


def test_only_small_changes_skip_the_code_review() -> None:
    text = _flat(_read(ISSUE_WORK))
    step = text[text.index("5. **Code review**") : text.index("6. **Ship.**")]

    assert "skip it only when all of these hold" in step
    assert "at most 30 changed lines" in step
    assert "the instructions agents follow" in step
    assert "Skipped: say so and why in the PR." in step


def test_the_review_file_is_a_requested_deliverable() -> None:
    # A general subagent note argues against writing review files.
    assert (
        "The review file is a deliverable your task explicitly asks for: a general "
        "rule against writing report or review `.md` files does not apply to it."
    ) in _flat(_read(REVIEWER))


@pytest.mark.parametrize("name", [ISSUE_WORK, PR_CREATION, REVIEWER])
def test_check_runs_in_the_worktree(name: str) -> None:
    # Without `-C` the check would look at the clean main checkout and pass.
    assert re.search(r"`py-check -C <\w+>", _flat(_read(name)))


def test_issue_assignee_is_the_current_user() -> None:
    # Quoted: PowerShell reads a bare @me as splatting.
    assert '--assignee "@me"' in _read(ISSUE_CREATION)


@pytest.mark.parametrize("name", WORKFLOW_SKILLS)
def test_both_status_modes_described(name: str) -> None:
    text = _flat(_read(name))

    assert "repository has issue statuses" in text.lower()
    assert "only open or closed" in text
    assert "Never set a status any other way." in text


def test_pyproject_template_is_valid_toml() -> None:
    tools = tomllib.loads(_read("templates/pyproject-tools.toml"))["tool"]

    assert {"ruff", "pyrefly", "pytest"} <= set(tools)


def test_plan_template_starts_as_draft() -> None:
    assert _read(PLAN).startswith("Status: draft\n")


def test_issue_plan_follows_the_issue_work_steps() -> None:
    text = _flat(_read(ISSUE_PLAN))

    # Written once: issue-plan reads issue-work's planning steps.
    assert "`${CLAUDE_SKILL_DIR}/../issue-work/SKILL.md`" in text
    assert "`${CLAUDE_SKILL_DIR}/../issue-work/plan.md`" in text
    assert "`Status: approved at <sha>`" in text
    assert "Never create a worktree or branch, write code or commit" in text
    assert "pr-flow start" not in text


def test_approved_plan_skips_planning() -> None:
    text = _flat(_read(ISSUE_WORK))
    plan_step = text[text.index("0. **Plan.**") : text.index("1. **Issue.**")]

    assert "`Status: approved at <sha>`" in plan_step
    assert "skip steps 1 and 2" in plan_step
    assert "`Status: draft`" in plan_step
    # Resuming in an existing worktree still reads the issue and the plan.
    resume = plan_step[: plan_step.index("Else,")]
    assert "`pr-flow issue <n>`" in resume
    assert "`<plan>`" in resume


def test_stale_plan_goes_to_the_owner() -> None:
    text = _flat(_read(ISSUE_WORK))

    assert "`git fetch origin`" in text
    assert "`git diff --stat <sha> origin/main -- <the files the plan names>`" in text
    assert "ask the owner (AskUserQuestion: update the plan" in text
    assert "Never change an approved plan silently." in text
    assert "A step of an approved plan that doesn't fit the code: ask the owner" in text


@pytest.mark.parametrize("name", [ISSUE_WORK, ISSUE_PLAN, PR_CREATION])
def test_reviewer_model_is_the_projects(name: str) -> None:
    assert "host model rules in `PORTABILITY.md`" in _flat(_read(name))
    guide = _flat(_read("PORTABILITY.md"))
    assert "overrides in `CLAUDE.md` first, then any legacy reviewer model" in guide
    assert "Other hosts use their own model settings" in guide


def test_instruction_migration() -> None:
    text = _flat(_read(INIT))
    assert "Move shared rules from `CLAUDE.md` to `AGENTS.md`" in text
    assert "model and effort overrides in `CLAUDE.md`" in text
    assert "replace legacy py-flow references" in text
    assert "verify both instruction files against the resolved paths" in text
    assert "option defaults to on when unavailable" in _read("PORTABILITY.md")
    assert _read("templates/CLAUDE.template.md").strip() == "@AGENTS.md"


@pytest.mark.parametrize("role", ["planner", "reviewer", "researcher"])
def test_portable_roles(role: str) -> None:
    _, metadata, body = _read(f"agents/{role}.md").split("---", 2)
    assert "effort:" not in metadata
    # Sessions also start the researcher outside the skills, so it names its own.
    assert ("model: haiku" in metadata) == (role == "researcher")
    assert ("model:" in metadata) == (role == "researcher")
    if role == "researcher":
        assert "tools: Read, Grep, Glob, WebSearch, WebFetch" in metadata
        assert "Decline edits" in body
        assert "URL or" in body
        assert "file path" in body
    guide = _flat(_read("PORTABILITY.md"))
    assert "inherit host defaults" in guide
    assert "explicit project overrides" in guide
    assert "If no independent reviewer can run, stop" in guide
    assert "Standalone or missing registration" in guide
    row = next(
        line
        for line in _read("PORTABILITY.md").splitlines()
        if f"py-flow:{role}" in line and line.startswith("|")
    )
    assert f"py_flow_{role}" in row
    assert "fresh" in row.split("|")[-2]
    assert f"/absolute/plugin/agents/{role}.md" in row.split("|")[-2]
