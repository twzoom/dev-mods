# Moving to dev-mods

The owner chose **dev-mods** for [#56](https://github.com/twzoom/claude-mods/issues/56).
The name covers GitHub status and issue workflows across Claude Code, Codex and standalone tools.
Existing users need take no action. The rollout still needs owner approval.

## When to rename on GitHub

Merge this plan first. Complete the backup in step 1 and stage the link and setup edits from step 2
on a branch. Confirm the old source works and the destination is still free. Then the owner can
[rename the existing repository](https://docs.github.com/en/repositories/creating-and-managing-repositories/renaming-a-repository)
to `dev-mods` in Settings under General. Leave the marketplace ID alone.
Immediately test both Git URLs and the existing marketplace registrations before merging the staged edits.
If either source fails, follow the rollback steps below.

## What depends on the name

| Surface | Current contract and update path |
| --- | --- |
| GitHub | `twzoom/claude-mods` is the clone URL and marketplace source in the [main guide](../README.md), [py-flow guide](../plugins/py-flow/README.md) and [gh-status guide](../plugins/gh-status/README.md). Audit external bookmarks, issue and PR links, release links and saved remotes too. |
| Catalog | [.claude-plugin/marketplace.json](../.claude-plugin/marketplace.json) declares `claude-mods` and relative sources `./plugins/py-flow` and `./plugins/gh-status`. Keep plugin names, skill prefixes, wrappers and paths stable. |
| Claude Code | `/plugin marketplace add twzoom/claude-mods`, then `/plugin install py-flow@claude-mods` and optionally `/plugin install gh-status@claude-mods`. Record marketplace auto-update preference. Refresh the marketplace and use `claude plugin update <plugin>@claude-mods` for each installed plugin, then restart. |
| Codex | `codex plugin marketplace add twzoom/claude-mods`, then `codex plugin add py-flow@claude-mods`. Inspect `[marketplaces.claude-mods]` and `[plugins."py-flow@claude-mods"]` in `$CODEX_HOME/config.toml`. For Git sources test `codex plugin marketplace upgrade claude-mods` followed by the add command and restart. Check hook trust. Codex status runs from files. |
| Claude settings | [Base settings](../setup/settings.base.json) use `extraKnownMarketplaces["claude-mods"].source.repo`, `enabledPlugins` for both qualified IDs and `pluginConfigs["gh-status@claude-mods"].options`. Both profiles set `pluginConfigs["py-flow@claude-mods"].options`. Update bootstrap reminders too. Leave `afterever/claude-mods` and the older `claude-gh-status` migration alone. |
| Standalone | Pull the checkout, refresh whole-plugin copies and restart agents and panes. Preserve skill search paths, PATH entries, reviewer profiles, terminal launch commands and project workflow files. |
| Maintenance | Audit the AGENTS heading, project name in `pyproject.toml` and `uv.lock`, and LICENSE attribution separately. Check py-flow's `test_plugin_files.py` and `test_installation.py`, setup's `test_bootstrap.py` and gh-status's `gh.test.ts` and `register.test.tsx`. Preserve old-ID fixtures and add new ones. |

## Proposed rollout

1. Record the last working commit, source URLs, plugin versions, scopes and enabled states.
   Back up settings and host registrations privately. Rehearse the steps below on disposable copies first.
2. After approval, move the repository to `twzoom/dev-mods` while keeping the catalog name `claude-mods`.
   Update clone links, marketplace add commands, setup source and reminders together. New installs still use
   `@claude-mods`. Keep the old GitHub path unused and test old URLs before relying on redirects.
   Existing HTTPS clones can run `git remote set-url origin https://github.com/twzoom/dev-mods.git`
   in the marketplace checkout. Preserve SSH for SSH clones and keep local directory names unchanged.
   Verify with `git fetch origin`. For registered sources, check the host's marketplace list and refresh
   the existing entry. If that fails, pause rollout and restore the old source.
3. Keep the legacy ID indefinitely unless a separate neutral catalog passes the checks below.
   To test `@dev-mods`, publish a second source with its own manifest and the same versioned plugin files.
   Keep releasing both from the same commit with matching py-flow Claude and Codex versions.
   Changing the only manifest in place would leave old qualified IDs without their catalog.
4. For opt-in migration, register the second source first. Disable the old copy before installing the new
   one at the original scope. Preserve disabled plugins. Copy options by exact ID and resolve conflicting
   values with the user. Keep old settings in the backup only where they would compete with live options.
   gh-status reads options across `gh-status@` entries. Bootstrap fills missing base keys, overwrites profile
   values and never removes stale keys. Preview both profiles with `--dry-run` and check a second run
   adds nothing. In Codex check the new registration, enabled state and hook trust after restart.
   Let each host build its own cache. Never move versioned cache directories by hand.

## Evidence required before retiring any identifier

On Windows and macOS use isolated homes (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` and a disposable user home).
Record OS, CLI versions, source, commit, installed versions and results for each row.

| Case | Pass condition |
| --- | --- |
| Clean install from each Git source | Both Claude plugins and Codex py-flow load after restart. All five skills appear once, wrappers run from an unrelated project and the status pane opens. |
| Existing install with old remote | Old clone and marketplace refresh still work. A new plugin version arrives through manual updates and Claude auto-update when enabled. Custom options, disabled states and scope survive. |
| Opt-in ID change | Repeat with both profiles, custom settings and one disabled plugin. Check one hook invocation per event, one pane, one skill set and no unexpected re-enablement after bootstrap or restart. |
| Standalone | Check both linked and copied skills, wrapper help, terminal status and existing project rules after pulling or replacing files. |
| Rollback | Rehearse the recovery below and verify the original versions, options and update path again. |

Windows baseline at `649df00` with local sources and the existing ID passed live py-flow installs on both
hosts and a Claude gh-status install. Replacing the local source from `9d5cf07` with `649df00` upgraded
py-flow from 0.15.0 to 0.16.0 via Claude update and Codex add. Git redirects, new IDs, restart behavior
and macOS remain unverified. Keep both update paths available until all rows pass and the owner approves retirement.

## Rollback

On a failed refresh, missing plugin, duplicate hook or changed setting, stop the rollout. Disable the new
copy, restore the saved registrations and settings, reinstall the recorded versions from the saved checkout
and restart. Restore standalone copies and launch paths. Verify the old catalog can deliver an update before
removing the failed registration. If the repository move broke old URLs, have the owner restore the original
repository name, revert the link and setup changes and restore saved remotes. Notify adopters of the new URL
to restore their old source too.
