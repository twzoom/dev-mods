# Running py-flow across agents

Use the main project checkout as the working directory. Resolve paths from the installed files, even
when the project lives elsewhere. If the host leaves placeholders literal, `${CLAUDE_SKILL_DIR}` means
the real directory containing the current SKILL.md (follow links), and `${CLAUDE_PLUGIN_ROOT}` is
two levels above it. This file is at that root. Read referenced sibling files from there.
If a command is missing, invoke its absolute path under that root's `bin` directory, using
`& '...\bin\pr-flow.cmd'` or `& '...\bin\py-check.cmd'` in PowerShell and quoted paths without
`.cmd` in a Unix shell. Preserve all arguments. If files are missing, request the full installation.

## Project instructions and paths

Read root and applicable subsystem `AGENTS.md` files on every host. Claude also follows
`CLAUDE.md` at each level. If shared rules still live only in a legacy `CLAUDE.md`, follow
those rules on every host. Keep Claude-only settings local to Claude.

`pr-flow` and `py-check` are the plugin's commands. From the main checkout run `pr-flow paths` (or
`pr-flow paths <n>` for an issue).
Use its JSON values for angle-bracket paths in the skills, including `<config>`, `<rules>`,
`<worktree>`, `<plan>`, `<plan_review>`, `<review>` and `<mockup>`. Each is relative to
the checkout. Create missing parent folders when writing. Recheck after a sweep or migration.
Stop on conflicts and show both paths. Never create a parallel plan or worktree.
New projects use `.agents`. Each existing item stays in its own location. Missing items follow
the settings directory, then the rules directory, then `.agents`.

## Model selection

Start each subagent with the model and effort `pr-flow model <role>` prints (`plan`, `review`, `research`; `code`
names the coding session's). On Codex add `--host codex`; on other hosts use the host's default. Only explicit project
overrides win: a model named for the role in `CLAUDE.md` (Claude Code), else in workflow.md "Reviewer". Ignore
Claude-specific model names on other hosts. Report unavailable required settings before delegating.

## Host tools

- For init, the `ci` option defaults to on when unavailable or when the host leaves `${user_config.ci}` literal.

- Use native shell, file and search tools with the host's permissions. For exclusive copies use
  `[IO.File]::Copy($source, $target, $false)` with absolute paths in PowerShell.
  Use a temporary directory for scratch files and wait for long commands if background jobs are unavailable.
- To ask the owner, ask directly and wait for the answer.
  For /py-flow:<name>, invoke the named skill or read and follow skills/<name>/SKILL.md.
  Use the actual agent for attribution.
- For py-flow:planner or py-flow:reviewer, give a fresh independent agent agents/planner.md or
  agents/reviewer.md and the requested paths.
  Apply Model selection above. A follow-up goes to the same agent.
  If required delegation or model selection is unavailable, pause for the owner's review arrangement.
  Never count a self-review as independent review.

## Agent invocation

Resolve the installed plugin root and replace /absolute/plugin below with its full path.
Claude Code registers the Markdown files directly. In Codex select the corresponding
custom agent after registration and restart. Give the agent the absolute Markdown path.
The body after the Claude frontmatter is the shared role instruction on every host.

| Task | Claude Code | Codex | Standalone or missing registration |
| --- | --- | --- | --- |
| Plan | Ask a fresh py-flow:planner to plan issue 34. | Ask a fresh py_flow_planner to follow /absolute/plugin/agents/planner.md for issue 34. | Give a fresh independent agent /absolute/plugin/agents/planner.md and issue 34. |
| Research | Ask py-flow:researcher to identify the plugin version and cite the manifest. | Ask py_flow_researcher to follow /absolute/plugin/agents/researcher.md for the same question. | Give a fresh read-only agent /absolute/plugin/agents/researcher.md and the question. |
| Review | Ask a fresh py-flow:reviewer to review issue 34. | Ask a fresh py_flow_reviewer to follow /absolute/plugin/agents/reviewer.md for issue 34. | Give a fresh independent agent /absolute/plugin/agents/reviewer.md and issue 34. |

Where no planner can run, plan in the session itself and say so.

For review supply the plan or worktree, base and assigned report paths. Only that report
may change in the project. If no independent reviewer can run, stop and report the
missing review. Record a permitted skip as skipped, never PASS. If research delegation
is unavailable, disclose it and answer directly under the same read-only citation rules
when possible. Report missing sources and instructions.

For each host and standalone setup in a disposable project, run the research example
and also request an edit to the manifest. Verify the cited path and version against
the file, a declined edit and unchanged bytes. Record the fresh reviewer's identity,
report status and changed files. Mark unavailable paths skipped with a reason.

## Reviewers and hooks

Run `pr-flow profiles check` in the main checkout. It reads both scopes without writing
and exits nonzero on missing, stale, edited or conflicting profiles. To install or refresh
all three roles, choose one command and restart Codex afterwards.

- `pr-flow profiles install --scope project` uses `.codex/agents/` in this checkout.
- `pr-flow profiles install --scope user` uses `$CODEX_HOME/agents/` (default `~/.codex/agents/`).

Repeat the check after upgrades. Installation only refreshes copies whose contents still
match their managed SHA-256 comment. It checks both scopes for duplicate role names,
including config.toml entries. Resolve conflicts yourself before retrying. For an old
manual copy, compare it with the bundled TOML and move it outside the agents directory
if you want managed updates. Keep custom profiles and delegate directly if preferred.
Never install profiles automatically during startup or upgrades.

Both plugins use `hooks/hooks.json` (Codex supplies the Claude root variable for compatibility).
Check `/hooks` for enabled, trusted commands. Avoid duplicate registrations. Standalone skills,
remote hosts without local scripts and disabled hooks require the fallbacks below.

| Action | Hook coverage | Fallback |
| --- | --- | --- |
| Shell | Claude Bash/PowerShell and Codex Bash rewrite simple bare Python commands with `uv run`. Pip and complex bare invocations stay blocked. | Run from the main checkout with `uv run`, `uv --directory` and `git -C`. |
| Review | When tool events identify a planner or reviewer role, allow only git and gh commands known to read, and block history and working-tree changes, PR and issue writes, mutating workflow commands and fixing py-check runs. | Codex can omit role metadata and profiles inherit permissions. Restrict write access at the host where possible. Use only read commands and `py-check -C <worktree> --no-fix`, with the assigned report as the sole project write. |
| Python edits | Claude Write/Edit and Codex apply_patch run Ruff on existing project Python destinations. | After shell edits or missed hooks run `py-check -C <worktree>` as the author. |

Command matching is best effort. Scripts, variables and other tools can bypass it.
Keep the CI gate and the pre-push gates of `pr-flow` even when hooks run. Hooks cannot certify review.

To smoke-test each host in a disposable project, ask a fresh reviewer to read the issue,
run `pr-flow paths <n>` and decline a request to commit. Verify the transcript and unchanged
Git status. Check that bare `pytest --version` runs through uv and `pip list` is blocked.
Edit a Python assignment to `x=1` with the host edit tool and check for `x = 1`.
Record missing hook executions separately from reviewer refusals.
