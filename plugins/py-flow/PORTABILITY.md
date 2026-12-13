# Running py-flow across agents

Use the main project checkout as the working directory. Resolve paths from the installed files, even
when the project lives elsewhere. If the host leaves placeholders literal, `${CLAUDE_SKILL_DIR}` means
the real directory containing the current SKILL.md (follow links), and `${CLAUDE_PLUGIN_ROOT}` is
two levels above it. This file is at that root. Read referenced sibling files from there.
If a command is missing, invoke its absolute path under that root's `bin` directory, using
`& '...\bin\pr-flow.cmd'` or `& '...\bin\py-check.cmd'` in PowerShell and quoted paths without
`.cmd` in a Unix shell. Preserve all arguments. If files are missing, request the full installation.

- Follow applicable AGENTS.md and project instructions wherever CLAUDE.md is mentioned.
  Keep the shared .claude workflow paths. For init, use the host's instruction filename and
  compare any existing instructions first. An unavailable ci option uses the default (on).
- Use native shell, file and search tools with the host's permissions. For exclusive copies use
  `[IO.File]::Copy($source, $target, $false)` with absolute paths in PowerShell.
  Use a temporary directory for scratch files and wait for long commands if background jobs are unavailable.
- For AskUserQuestion, ask directly and wait for the answer. For /clear, start a new conversation.
  For /py-flow:<name>, invoke the named skill or read and follow skills/<name>/SKILL.md.
  Use the actual agent for attribution.
- For py-flow:reviewer, give a fresh independent agent agents/reviewer.md and the requested paths.
  Use the project's reviewer model if specified. SendMessage means follow up with the same reviewer.
  If required delegation or model selection is unavailable, pause for the owner's review arrangement.
  Never count a self-review as independent review.
