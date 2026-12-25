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
STACKED = "skills/pr-creation/stacked.md"
MANUAL = "skills/pr-creation/manual.md"
AGENT_CHECK = "skills/pr-creation/agent-check.md"
TEMPLATE = "templates/workflow.md"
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
    "skills/issue-work/mockups.md": {"Privacy"},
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
    PR_CREATION: {"Privacy"},
    AGENT_CHECK: {"Agent check"},
    STACKED: {"Stacked PR"},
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
    assert "at most 100 changed lines" in step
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


def test_issue_model_at_creation() -> None:
    text = _read(ISSUE_CREATION)
    assert "--label <model:balanced|model:strongest>" in text
    assert "pr-flow tiers --provision" in text
    tiers = _flat(_read("skills/issue-creation/tiers.md"))
    assert "pr-flow tiers --open" in tiers
    assert (
        "Never change a model label that is already there unless the owner asks"
        in tiers
    )


def test_split_reclassifies_children() -> None:
    text = _flat(_read(ISSUE_WORK))
    assert "classify each child independently" in text
    assert "The narrowed parent keeps its label" in text


def test_model_never_stops_work() -> None:
    text = _flat(_read(ISSUE_WORK))
    assert "never stop, wait or relaunch because of it" in text
    assert "--verify" not in text.replace("--no-verify", "")


def test_plan_handoff_uses_issue_model() -> None:
    text = _flat(_read(ISSUE_PLAN))
    assert "model and effort from a fresh `pr-flow coding" in text
    assert text.index("read-only smoke test") < text.index("pr-flow coding")


@pytest.mark.parametrize("name", WORKFLOW_SKILLS)
def test_both_status_modes_described(name: str) -> None:
    text = _flat(_read(name))

    assert "repository has issue statuses" in text.lower()
    assert "only open or closed" in text
    assert "Never set a status any other way." in text


def test_pyproject_template_is_valid_toml() -> None:
    tools = tomllib.loads(_read("templates/pyproject-tools.toml"))["tool"]

    assert {"ruff", "pyrefly", "pytest"} <= set(tools)


def test_plan_template_has_no_status() -> None:
    assert _read(PLAN).startswith("# Issue #<n>: <title>\n")


def test_issue_plan_follows_the_issue_work_steps() -> None:
    text = _flat(_read(ISSUE_PLAN))

    # Written once: issue-plan reads issue-work's planning steps.
    assert "`${CLAUDE_SKILL_DIR}/../issue-work/SKILL.md`" in text
    assert "`${CLAUDE_SKILL_DIR}/../issue-work/plan.md`" in text
    assert "Never create a worktree or branch, write code or commit" in text
    assert "pr-flow start" not in text


def test_plans_never_need_approval() -> None:
    text = _flat(_read(ISSUE_WORK))
    plan_step = text[text.index("2. **Plan.**") : text.index("3. **Worktree.**")]

    assert "Never ask the owner to approve a plan, reviewed or not." in plan_step
    assert "findings of a required plan review are fixed" in plan_step
    plan_ahead = _flat(_read(ISSUE_PLAN))
    assert "without asking the owner to approve it" in plan_ahead
    for name in (ISSUE_WORK, ISSUE_PLAN, PLAN):
        assert "Status: approved" not in _read(name)
        assert "Status: draft" not in _read(name)
        assert "approved plan" not in _flat(_read(name))


def test_existing_plan_skips_planning() -> None:
    text = _flat(_read(ISSUE_WORK))
    plan_step = text[text.index("0. **Plan.**") : text.index("1. **Issue.**")]

    assert "when `<plan>` exists: read it and the issue" in plan_step
    assert "only what is missing of step 2" in plan_step
    assert "a required plan review) and go to step 3" in plan_step
    assert "Ignore a `Status:` line in an older plan." in plan_step
    # Resuming in an existing worktree still reads the issue and the plan.
    resume = plan_step[: plan_step.index("Else,")]
    assert "`pr-flow issue <n>`" in resume
    assert "`<plan>`" in resume


def test_resuming_keeps_the_worktree_and_scope() -> None:
    text = _flat(_read(ISSUE_WORK))
    assert "A worktree that exists: continue from its commits." in text
    assert "narrows the scope" in text
    assert "Behind `main`: merge it" in _flat(_read(PR_CREATION))


def test_stale_plan_is_adapted() -> None:
    text = _flat(_read(ISSUE_WORK))

    assert "`git fetch origin`" in text
    assert "still fits the files it names on `origin/main`" in text
    assert "A step of the plan that doesn't fit the code: adapt it and say so" in text
    assert 'Ask the owner only what "Decide" in step 2 leaves to them.' in text


@pytest.mark.parametrize("name", [ISSUE_WORK, ISSUE_PLAN])
def test_reviewer_model_is_the_projects(name: str) -> None:
    text = _flat(_read(name))
    assert "the model and effort `pr-flow model <role>` prints" in text
    assert 'in `CLAUDE.md`, or in `workflow.md` "Reviewer", wins' in text
    guide = _flat(_read("PORTABILITY.md"))
    assert 'in `CLAUDE.md` (Claude Code), else in workflow.md "Reviewer"' in guide
    assert "on other hosts use the host's default" in guide
    assert "Only a model named here" in _flat(_read(TEMPLATE))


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
    assert "`pr-flow model <role>` prints" in guide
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


def test_one_review_pass() -> None:
    for name in (ISSUE_WORK, PR_CREATION, MANUAL, REVIEWER):
        text = _flat(_read(name)).lower()
        assert "verify fix" not in text
        assert "reviewer verif" not in text
        assert "verifies" not in text
        assert "## verify" not in text


def test_only_blocking_code_fixes_get_one_check() -> None:
    text = _flat(_read(ISSUE_WORK))
    step = text[text.index("**Fix check**") : text.index("6. **Ship.**")]
    assert "once, only when fixing a BLOCKING finding changed more than tests" in step
    assert "the same reviewer" in step
    assert "BLOCKING: don't ship, ask the owner. No other second pass." in step
    reviewer = _flat(_read(REVIEWER))
    assert "## Fix check" in reviewer
    assert "Don't review the rest of the branch again" in reviewer
    assert "one check of the fixes when a BLOCKING finding" in _flat(_read(TEMPLATE))


def test_planning_rules() -> None:
    skill, template = _flat(_read(ISSUE_WORK)), _flat(_read(TEMPLATE))
    for text in (skill, template):
        assert "a migration or anything that deletes data" in text.lower()
        assert "stored data or a public API" in text
        assert "more than one commit" in text.lower()
        assert "migration or" in text
        assert "deletes data" in text
    assert "a fresh `py-flow:planner`" in skill
    # Size alone never starts a planner, but a longer plan is kept in a file for a resume.
    assert "Plan in this session; when the issue needs more than one commit" in skill
    planner = skill[: skill.index("a fresh `py-flow:planner`")].rsplit(". ", 1)[1]
    assert "commit" not in planner
    assert "at most 100 changed lines" in template


@pytest.mark.parametrize("name", [ISSUE_WORK, ISSUE_CREATION])
def test_size_never_splits(name: str) -> None:
    text = _flat(_read(name))
    assert "1,000" not in text
    assert "or suggest it, because of its size" in text
    assert re.search(r"only when the owner asks", text, re.IGNORECASE)


def test_questions_reach_the_dashboard() -> None:
    text = _flat(_read(ISSUE_WORK))
    assert "through the host's question tool" in text
    assert "end the turn with the questions as its last message" in text
    assert "in the dashboard (Review mockups)" in _flat(
        _read("skills/issue-work/mockups.md")
    )


@pytest.mark.parametrize("name", [ISSUE_WORK, ISSUE_CREATION])
def test_decisions_are_reported(name: str) -> None:
    text = _flat(_read(name))
    assert (
        "public APIs, stored data, product direction and anything hard to undo" in text
    )
    assert 'headed "Decisions made"' in text


@pytest.mark.parametrize(
    "name",
    [
        ISSUE_WORK,
        ISSUE_CREATION,
        PR_CREATION,
        AGENT_CHECK,
        "skills/issue-work/mockups.md",
    ],
)
def test_mockups_only_on_request(name: str) -> None:
    assert "hen the owner asks for mockups" in _flat(_read(name))


@pytest.mark.parametrize("name", [x for x in TEXTS if not x.startswith("templates/")])
def test_host_neutral(name: str) -> None:
    text = _read(name)
    for word in ("AskUserQuestion", "SendMessage", "`/clear`"):
        assert word not in text
    for line in text.splitlines():
        if "PORTABILITY.md`" in line:
            assert "only when the host isn't Claude Code" in line


def test_mockup_approval_on_issue() -> None:
    work = _read(ISSUE_WORK)
    assert (
        work.index("**Worktree.**")
        < work.index("mockups.md")
        < work.index("**Code review**")
    )
    guide = _flat(_read("skills/issue-work/mockups.md"))
    assert (
        guide.index("commit only the preview code locally")
        < guide.index("clean worktree")
        < guide.index("pr-flow check <n>")
    )
    assert guide.index("git merge-base") < guide.index("POST each inspected PNG")
    for term in (
        "Zero screenshots is a failed capture",
        "exit 1 (no common ancestor)",
        "only numbered issue folders and PNG files",
        "Stop on conflict or unverifiable history",
        "On a concurrent update, repeat step 1",
        "HTML local at `<mockup>`",
        "each board",
        "PNG",
        "small view",
        "pr-flow check <n>",
        "only test data",
        "orphan `mockups`",
        "base_tree",
        "empty array for the first commit",
        "<n>/01-board.png",
        "one issue comment headed **Mockups**",
        "blob/SHA/N/01-board.png?raw=true",
        "pr-flow issue <n>",
        "owner's own comment after the latest Mockups post",
        "before any further UI or template code",
        "fresh approval",
    ):
        assert term in guide
    assert "hold shipping until approved" in _read(PR_CREATION)
    assert "approved images" in _read(AGENT_CHECK)


def test_rare_paths_are_linked() -> None:
    skill = _read(PR_CREATION)
    assert "`${CLAUDE_SKILL_DIR}/stacked.md`" in skill
    assert "`${CLAUDE_SKILL_DIR}/manual.md`" in skill
    assert "`${CLAUDE_SKILL_DIR}/agent-check.md`" in skill
    init = _read(INIT)
    assert "`${CLAUDE_SKILL_DIR}/upgrade.md`" in init
    assert "`${CLAUDE_SKILL_DIR}/starter.md`" in init
    work = _read(ISSUE_WORK)
    # Read by issue-plan too, where placeholders stay literal.
    assert "${CLAUDE_" not in work
    assert "`../pr-creation/stacked.md`" in work
    assert "`../pr-creation/manual.md`" in work
    assert "ask the owner before deleting any file" in work
    assert "`${CLAUDE_SKILL_DIR}/../pr-creation/manual.md`" in _read(ISSUE_PLAN)
