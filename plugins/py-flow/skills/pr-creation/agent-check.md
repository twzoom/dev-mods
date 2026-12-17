# Agent check

For `merge:auto` PRs, before `ship`. Due when the branch changes anything under `[visible] paths` (`ship` checks these
itself), or when the issue's purpose is a visible change, whatever the paths: then pass `--visible` to `ship`, which
makes every later head of the worktree need the check too. The project's own steps (test data, other output to compare,
setup) are in `workflow.md` "Agent check".

For a new screen or a redesign compare with the approved images in the latest Mockups comment,
including small view screenshots. For other visible changes compare with the behavior the issue describes.

- App: write a step file to the scratchpad that fills the app with test data and screenshots the changed screens.
  Run `pr-flow check <n> --steps <file> --out <scratchpad dir>` (it starts the app, runs the steps and stops it), then
  read the screenshots and compare. A step-file mistake is fixed and re-run, not a reason to relabel.
- Every due check ends in `pr-flow checked <n> --note <text> --head <sha>`, also when nothing shows
  (`--note "no visible effect"`, no screenshots needed). The sha is the one `check` printed, or the worktree HEAD the
  output was produced at. After any later commit, check again.
- Difference: fix it, check again, `checked` and `ship`. One fix round (other re-runs don't count).
- Relabel when the check can't be done (a missing tool: report the install command, don't download it yourself; or a
  state the tool can't reach even with test data) or a difference remains or needs an owner decision:
  `pr-flow relabel <n>`, then `ship` (it starts the review app) and report why.

Report the screenshots or files compared, the mockup boards or described behavior, the head and the result.
