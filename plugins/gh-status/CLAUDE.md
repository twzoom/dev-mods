# gh-status

A Claude Code mod: a right-hand pane showing the GitHub state of the current repo (CI runs, PRs, issues, local branch state) with Work / Plan / Merge / Link actions. See README.md for user-facing behavior and options.

## Layout

- `hooks/register.tsx`: the plugin entry. Atoms (`snapshot`, `collapsed`, `note`, `query`, `started`), event hooks, the `ui.render` pane, and the actions (`startWork` for Work, Resume and Plan, with `localOptions` and `isRunnable`; `merge`, `openWeb`).
- `hooks/gh.ts`: pure logic with no engine imports: `gh`/`git` argv builders, parsers (`parsePrs`, `parseIssues`, `parseGitStatus`), `fetchSnapshot`, `fillTemplate`, `ownOptions`, `canRun`, `mergeStatus`, `workState`. Keep new logic here so it is testable.
- `hooks/gh.test.ts`: tests for `gh.ts`.
- `hooks/register.test.tsx`: tests for the hooks in `register.tsx`.
- `types/index.d.ts`: `Snapshot` types and the `PluginState` declaration for the atoms. Add a new atom here too.
- `.claude-plugin/plugin.json`: manifest and `userConfig` options. A new option goes here, in `register()`'s `cfg`, and in the README table.
- `.claude-plugin/types/`, `tsconfig.json`: generated engine typings, gitignored. Don't edit or commit.

## Develop

Paths here are relative to `plugins/gh-status/`; run these from the repo root:

    claude plugin validate plugins/gh-status
    claude plugin test plugins/gh-status
    claude --plugin-dir plugins/gh-status

There is no local `tsc`/npm setup; `claude plugin validate` is the type and manifest check.

## Gotchas

- `session.start` fires once per process, never on `/clear`. Anything that must survive a conversation swap (`/clear`, `/resume`, `/branch`) belongs in the `classic.SessionStart` hook, which reopens the pane and refreshes.
- Don't use the `session.load` event: Claude Code older than 2.1.333 rejects the whole module over it. Going back to it is tracked in #7.
- `/clear` leaves `<local-command-caveat>` and `<command-name>/clear` rows in `$.session.messages()`. Filter them before treating the session as having history (see `startWork`).
- `gh` output may not be an array; parsers must tolerate that. A failed refresh keeps the last good snapshot.
- Pane buttons need unique `key`s; the pane runs `gh` through `$.process.run` with a 30 s timeout.
- `register`'s `options` are the user-level ones only; a project's `pluginConfigs` never reaches them. The prompts are read again from `.claude/settings.local.json` at each press (`localOptions`); never from the committed `.claude/settings.json`.
- Windows is the primary dev platform; keep argv arrays (no shell strings).

## Git

Small commits with imperative messages (see `git log`). Don't commit `node_modules/` or the generated types.

## Versioning

Bump `version` in `.claude-plugin/plugin.json` (patch for fixes, minor for features) in every commit that changes plugin behavior. Plugin updates are keyed on that field, so without a bump other sessions see "same version" and never get the change.
