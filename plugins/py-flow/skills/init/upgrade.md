# Upgrade

Run only `pr-flow upgrade` from the main checkout, with `--skip-ci` when CI is skipped. Show the proposed diff and
explain the manual comparisons separately. Keep local content private. Check the project has a checkpoint including
untracked files. Ask for explicit approval of this preview before running its exact `--apply` command. On refusal
stop. On conflicts or stale approval resolve with the owner and preview again. Never migrate state as part of an
upgrade. Report the version, verification and recovery steps. Repeat the preview with the same options to confirm no
changes remain.

Offer two independent choices even on a current installation. Ask before each change. Only on an explicit yes,
run the corresponding command from the main checkout and report its result. Approval of a preview covers neither.

- Restore Claude's working directory after each command by setting CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1
  in .claude/settings.local.json with **pr-flow preferences --restore-directory**.
- Enable GitHub's Automatically delete head branches for origin with **pr-flow preferences --delete-heads**.
