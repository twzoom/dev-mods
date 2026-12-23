# Mockups on the issue

Only when the owner asks for mockups. Without that request nothing here holds up the work.

On resume, read `pr-flow issue <n>` first. If there is already a Mockups comment for this design,
go straight to the approval step. Never treat a plan as design approval.

## Prepare one preview

- Keep the HTML local at `<mockup>`. Render it in a browser and capture each board separately
  as a full, unclipped PNG, numbered in reading order.
- For a small view you may instead build just that view in the issue worktree. For each revision,
  follow step 4's checks and attribution rules to commit only the preview code locally.
  From the clean worktree run `pr-flow check <n> --steps <file> --out <scratchpad dir>`
  as in `../pr-creation/agent-check.md`. Use a fresh output directory outside the worktree.
  Verify every expected screenshot exists. Zero screenshots is a failed capture.
  Stop coding there. This preview does not count as the final agent check.

Follow `workflow.md` "Privacy". Use only test data. Inspect every PNG and its metadata before
uploading anything. Exclude private details, browser chrome and unrelated files. If rendering,
inspection or publication fails, report the blocker and pause for the owner.

## Publish one revision

Use `gh api` against the issue repository under `repos/{owner}/{repo}/git`. Keep images off
the issue branch. Never merge the orphan `mockups` branch or force an update.

1. GET `ref/heads/mockups`. For an existing tip, GET `commits/<tip>` for its tree SHA.
   Before any write, fetch both tips and verify complete history. Run
   `git merge-base <tip> <main-sha>` and require exit 1 (no common ancestor).
   Inspect the tree and history to confirm this is the issue PNG archive, with only numbered
   issue folders and PNG files. Stop on conflict or unverifiable history.
   Only bootstrap after confirming the branch is absent in the accessible repository.
2. POST each inspected PNG to `blobs` with base64 content and encoding. POST `trees` with
   the previous tree as `base_tree` to preserve other issues, and one entry per blob
   (path `<n>/01-board.png`, etc., mode `100644`, type `blob`, blob SHA). For the first tree
   omit `base_tree`. Pass JSON through stdin with `--input -`.
3. POST `commits` with a message naming the issue, the new tree SHA and `parents` containing
   only the previous tip, or an empty array for the first commit. PATCH `refs/heads/mockups`
   with the new SHA and force false, or POST `refs` with ref `refs/heads/mockups` and the SHA
   on first creation. On a concurrent update, repeat step 1 and rebuild on the verified tip. If this
   issue's folder changed, check the issue for a newer preview before proceeding.
4. Post one issue comment headed **Mockups** with `gh issue comment <n> --body-file <file>`.
   Include every image with a descriptive label and a tappable link. Substitute the repository,
   full published commit SHA and image path in this pattern so old approvals keep their meaning.

   ```md
   [![Board 1](https://github.com/OWNER/REPO/blob/SHA/N/01-board.png?raw=true)](https://github.com/OWNER/REPO/blob/SHA/N/01-board.png)
   ```

   Run `pr-flow phase <n> mockups` after the comment succeeds. End the turn by asking the owner to
   approve or request changes, in the dashboard (Review mockups) or by replying on the issue. Leave the images after merge.

## Approval

Read `pr-flow issue <n>` and verify the owner's own comment after the latest Mockups post
before any further UI or template code. An approval given in the dashboard is such a comment too.
If missing or unclear, pause. On requested changes, revise only the preview, publish a new Mockups comment and wait for fresh approval.
Run `pr-flow phase <n> clear` when moving on or beginning a revision. Proceed only with explicit approval of the latest revision and no outstanding changes.
