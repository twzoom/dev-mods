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

From the main checkout run `pr-flow paths` (or `pr-flow paths <n>` for an issue).
Use its JSON values for angle-bracket paths in the skills, including `<config>`, `<rules>`,
`<worktree>`, `<plan>`, `<plan_review>`, `<review>` and `<mockup>`. Each is relative to
the checkout. Create missing parent folders when writing. Recheck after a sweep or migration.
Stop on conflicts and show both paths. Never create a parallel plan or worktree.
New projects use `.agents`. Each existing item stays in its own location. Missing items follow
the settings directory, then the rules directory, then `.agents`.

## Model selection

Claude uses project model and effort overrides in `CLAUDE.md` first, then any legacy reviewer
model in workflow.md, then the plugin agent's frontmatter. Other hosts use their own model
settings and defaults. Ignore Claude model names and effort on other hosts.

## Host tools

- For init, the `ci` option defaults to on when unavailable or when the host leaves `${user_config.ci}` literal.

- Use native shell, file and search tools with the host's permissions. For exclusive copies use
  `[IO.File]::Copy($source, $target, $false)` with absolute paths in PowerShell.
  Use a temporary directory for scratch files and wait for long commands if background jobs are unavailable.
- For AskUserQuestion, ask directly and wait for the answer. For /clear, start a new conversation.
  For /py-flow:<name>, invoke the named skill or read and follow skills/<name>/SKILL.md.
  Use the actual agent for attribution.
- For py-flow:reviewer, give a fresh independent agent agents/reviewer.md and the requested paths.
  Apply Model selection above. SendMessage means follow up with the same reviewer.
  If required delegation or model selection is unavailable, pause for the owner's review arrangement.
  Never count a self-review as independent review.

## Reviewers and hooks

Claude Code registers `py-flow:reviewer` from `agents/reviewer.md`. For local Codex, copy
`agents/py_flow_reviewer.toml` to an unused file of the same name under `.codex/agents/`
in the project or `~/.codex/agents/` for all projects. Restart and select `py_flow_reviewer`
when spawning. Supply the absolute installed path to `agents/reviewer.md` and the issue
and report paths. Refresh the copy after upgrades. Without custom roles, give the same
instructions to a fresh agent. If no independent reviewer can run, stop and report the
missing review. Record a permitted skip as skipped, never PASS.

Both plugins use `hooks/hooks.json` (Codex supplies the Claude root variable for compatibility).
Check `/hooks` for enabled, trusted commands. Avoid duplicate registrations. Standalone skills,
remote hosts without local scripts and disabled hooks require the fallbacks below.

| Action | Hook coverage | Fallback |
| --- | --- | --- |
| Shell | Claude Bash/PowerShell and Codex Bash reject bare Python tools and entering issue worktrees. A supplied subagent ID exempts the worktree guard. | Run from the main checkout with `uv run`, `uv --directory` and `git -C`. |
| Review | When tool events identify either reviewer role, block history changes, PR and issue writes, mutating workflow commands and fixing py-check runs. | Codex can omit role metadata and profiles inherit permissions. Restrict write access at the host where possible. Use only read commands and `py-check -C <worktree> --no-fix`, with the assigned report as the sole project write. |
| Python edits | Claude Write/Edit and Codex apply_patch run Ruff on existing project Python destinations. | After shell edits or missed hooks run `py-check -C <worktree>` as the author. |

Command matching is best effort. Scripts, variables and other tools can bypass it.
Keep the full suite and CI gates in pr-flow even when hooks run. They cannot certify review.

To smoke-test each host in a disposable project, ask a fresh reviewer to read the issue,
run `pr-flow paths <n>` and decline a request to commit. Verify the transcript and unchanged
Git status. Check that bare `pytest --version` is blocked and `uv run pytest --version` works.
Edit a Python assignment to `x=1` with the host edit tool and check for `x = 1`.
Record missing hook executions separately from reviewer refusals.
