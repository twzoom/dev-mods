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
