# Manual PRs and cleanup

Owner comments: fix them, run `py-check -C <worktree>`, commit and `ship` again (it pushes and restarts the review
app), then give the new link. After the owner merges: `pr-flow cleanup <n>` (or the next session's `sweep`); both stop
the app first. Closed unmerged or app no longer wanted: `pr-flow stop <n>`, `pr-flow status <n> backlog`, and ask
before deleting anything.

`cleanup` skips (and says why) when the PR isn't merged, the worktree is dirty or the branch has unpushed commits.
Before deleting, it kills the processes run from the worktree and test-renames the folder; if something else holds it
(a shell or session sitting there, an editor, an open file), it fails with nothing deleted and names likely holders.
Usually that is this session after the filetree plugin's "Follow work" ran `/cd` into it: ask the owner to `/cd` back
to the main checkout (and suggest "Follow work" off in `/config` under filetree), then re-run `cleanup`. A half-removed
folder (no `.git`) is deleted by `cleanup` or `sweep` if nothing in it differs from the branch; otherwise it lists the
files: show the owner and ask before deleting any.
