# Upgrade

Run only `pr-flow upgrade` from the main checkout, with `--skip-ci` when CI is skipped. Show the proposed diff and
explain the manual comparisons separately. Keep local content private. Check the project has a checkpoint including
untracked files. Ask for explicit approval of this preview before running its exact `--apply` command. On refusal
stop. On conflicts or stale approval resolve with the owner and preview again. Never migrate state as part of an
upgrade. Report the version, verification and recovery steps. Repeat the preview with the same options to confirm no
changes remain.
