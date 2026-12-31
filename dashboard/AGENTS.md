# Dashboard

Read the [repository instructions](../AGENTS.md). Start with `just dash` from the checkout. Use
`just dash --sample` for made-up repositories. A running instance is reused, including in sample mode.
Stop it with Ctrl+C in its original terminal. An isolated review preview uses
`node dashboard/server/start.ts --sample --port 4181`.

The server uses Node 24 TypeScript and built-in modules only. npm is confined to `web/`, where
React, TypeScript and Vite render the dashboard. Keep the lockfile committed and build output ignored.
Do not use Git or GitHub commands for repository discovery or sample data.

Writes and searches are token-protected JSON posts. `/api/merge` takes `folder`, `number` and the PR's `head`, refuses
a blocked or changed PR (409), and merges with gh-status's `mergePr` and defaults in the repo's main checkout. A PR into the
default branch is merged only if a new read of it shows that the PR contains it. Otherwise the branch is updated instead
(`updated`), or nothing happens and the answer says why, with `untested` when the page may post again with `untested: true`
to merge the commit as it is.
`/api/merge-ready` takes `folder` and `prs` (`number` and `head` each) and starts a run that merges those `merge:manual` PRs one
at a time, or `folder` and `stop: true` to stop it; a PR that changed or is not ready is a 409.
`/api/batch` takes `folder`, `numbers` (1 to 50 open issues), `host` and optionally `preview: true`, which answers the order and
starts nothing, or `folder` and `stop: true`. A refusal is a 409. The order's `warnings`
name open dependencies outside the batch, and its `add` lists the ones that can be picked too.
To confirm Stop batch or Defer, send `folder`, the batch `id`, the previewed `affected` issue numbers and either
`stop: true` or `defer: <issue number>`. An outdated preview is a 409.
`/api/search` takes `folder` and `query` (GitHub issue search). In sample mode nothing runs `gh`: merge answers
`Sample data: nothing merged` and search matches title words.

`/api/planet` takes `folder` and `style` (an id from `planets.ts`, or `sun`). The settings key `planets` holds
`{"<folder>": {"style": "<id>"}}`. Only one repo is the sun; picking it for another gives the old sun that repo's
previous planet. Sample mode keeps the choice in memory.

`/api/start` takes `folder`, `number`, `action` (`work`, `resume`), `host` (`claude`, `codex`) and optionally
`context` (one line, at most 300 characters, added to the prompt) or `share` (the ID of dropped files), never both. It starts one agent without a window,
with the balanced tier when the issue has no clear model label.
`/api/session-start` takes `folder`, `host` and optionally `prompt` (at most 8,000 characters, passed on exactly as typed), `share`, `model` and `effort`.
It starts a session without an issue. One at a time per repository; a second one meanwhile is a 409.
`/api/agent` takes `host`, `id` and an `action` that session lists in `actions`: `terminal`, `stop`, `transcript` or
`dismiss`. It sends the agent nothing: for Codex it records that a session the dashboard does not follow is over, for Claude that the
owner dealt with what a `blocked` session asked for (`request:claude:<id>` in `dismissed/`; see What an agent waits on). Both take
the session's `at` as the page shows it; a newer one is a 409.

Every row must have a way off the page, and Stop can fail. So every one without `dismiss` gets `hide` (`withWayOut` in `server/sessions.ts`), which
also takes `at`: it stores `hidden:<host>:<id>`, and the page leaves the row out until the session's time is newer. It
stops and deletes nothing, and batches, fixes and Clean up still see the session (`Session.hidden`). So does the server's own state:
only `shown()` and the Inbox leave it out. `/api/start` answers `dismissed: true` with its 409 when only hidden agents are on the
issue, and the page may post again with `dismissed: true`. A test goes through the states and fails on a row without a way out.
`/api/inbox-dismiss` takes the `id` of a cache warning in `state.inbox` and hides it on every page until the agent's next turn; one that is gone is a 409.
`/api/sessions-clear` takes `sessions` (`host` and `id` each) and hides those that are `clearable` (`ended.ts`) on every page until something happens in them; with none left it is a 409. It deletes nothing.
`/api/answer` takes `host`, `id`, the `ask` it answers and either `answers` (per question ID the picked labels and own words, with an optional `shares`: per question ID the ID of dropped files) or
`allow` with an optional `reason` for a denial. `/api/reply` takes `host`, `id`, `text`, `at`, the session's time as the page
shows it, and `ends: true` when the owner knows that this ends work the agent still runs; without it that is a 409. An optional `share` allows an empty `text`. `/api/mockups` (`folder`, `number`), `/api/mockup-image` (also `comment`, `index`) and `/api/mockup-review` (also `comment`,
`approve`, `text`, `host`, `id`, `at`, `ends`) show and decide on an issue's latest mockups. Anything that moved on since is a 409,
with `outdated: true` for newer mockups.

`/api/share` stores one drop. Its body (`application/x-dev-mods-share`) is a line of JSON (`DropManifest` in `types.ts`), then the bytes
of all files in that order. It answers the share's ID and its items. `/api/share-remove` takes `share` and `item`. A refusal is a 409,
with `gone: true` and the `share` when its copies are no longer there.

`/api/review` (`folder`, `number`) answers a PR's diff with the owner's draft. `/api/review-draft` takes one `change` more (`ReviewChange` in
`types.ts`) and answers the draft as it is then. `/api/review-send` (also `head`, `rev`, `summary`) posts it, and `/api/review-resume` (also
`host`, for when a new agent has to start) tells the agent. A refusal is a 409, with `outdated: true` when the page has to read again.

`/api/transcribe` takes a recording (`audio/wav`, 16 kHz mono 16-bit, at most 12 MB) and answers its `text`. A second one at a time is a 409.

`GET /api/transcript` (`host`, `id`, `count` from 1 to 2000) is an event stream of its own with the last `count` entries of a session's
transcript and then what is added (`TranscriptPart` in `types.ts`). A session without a transcript is a 404.

`/api/pairing` makes a pairing code and `/api/remote` (`on: true`) turns remote mode on; phones get neither. `/api/device-remove` takes the `id` of
a phone. `/api/pair` and `/api/session` exist for phones only (see Phone access). A refusal is a 409.

UI changes follow [the design](docs/design.md); colors and sizes come from `web/src/tokens.ts`.

`state.inbox` lists what needs the owner. `server/inbox.ts` derives it from each scan with one producer per kind;
only the IDs of dismissed items and cleared sessions are stored, each with its time (`server/dismissed.ts`). A new kind adds a producer, its `InboxKind` in `types.ts` and its status in `web/src/WorkRow.tsx`.

`web/src/work.ts` joins issues, sessions, pull requests and Inbox items into the rows of Home and the repo screens, and gives each
one stage. Every session and Inbox item must end up on a row. `RepoCard.tsx` is a repo on Home; what belongs to none is under Elsewhere. `web/src/useWork.tsx` holds what a row can do, `Answer.tsx` the forms
below it and `Mockups.tsx` the mockup dialog.

## Settings and state

State belongs in `~/.dev-mods/`. The settings file contains `root` (absolute path, default
the checkout's parent), `ignore` (folder names), `enterpriseHosts` (custom GitHub Enterprise
hostnames), `homeView` (`list`, the default, or `solar`), and objects `agents`, `updates`,
`planets`, with the optional `ci` (`autoFix`, default true, and `attempts`, 0 to 10, default 2), `conflicts` (the same, default 5
attempts) and `batch` (`atOnce`, how
many batch issues may be in work at once, 1 to 100, no limit without it) and `cache` (`claudeMinutes`, default 60; `warnMinutes`,
default 10; `codexMinutes`, no default, so Codex gets no cache warning). Unknown keys are preserved.
Optional `limits.fiveHourStartBelow` and `limits.weeklyStartBelow` are percentages used from 0 to 100.
They default to 80 and 90 respectively. Set either to 100 to disable that check.
The optional `voice` settings are `model` for the whisper.cpp model file and `whisper` for the `whisper-cli` to use instead of the one on `PATH`.
Both are absolute paths, read again on every scan and transcription. `remote` is `tailscale` or left out (see Phone access).
Never store long-lived credentials; of a paired phone's token only the SHA-256 hash is kept. GitHub access goes through gh auth per host.
The token of a `just dash` belongs only in the owner-only lock, the pipe to its supervisor, the opened URL fragment and the answer to a paired phone's `/api/session`. API requests
carry the token in a header. Bind to loopback, validate Host and send no CORS headers.
Verify the lock's process start time and challenge response before reopening a running instance.

Put each kind of persistent data in its own subfolder, such as `activity/`, `events/pr-flow/`,
`events/sessions/`, `asks/`, `dismissed/`, `ci/`, `batches/`, `reviews/`, `shares/`, `choices/`, `voice/`, `remote/` and `builds/`. Only `settings.json`, `dashboard.lock`, `devices.json`,
`limits.json` and `updates.jsonl` sit at the top of the folder. The status line owns `limits.json` and `limits/`. Every JSON line includes `"v": 1`.
Use UTF-8 and node:path for filesystem operations.

The server reads GitHub through the gh-status runner and shared parsers. It refreshes on action
completion and versioned pr-flow notes, with a ten-minute backup interval. Git ref notifications
read local Git state only. Automatic local Git reads disable configured fsmonitor commands. Keep
the discovery root limited to trusted Git checkouts. Active checks, ready manual PRs and
`merge:auto` PRs whose checks passed are polled at 30-second intervals. When a polled PR closes or moves,
or a poll failed while there are such PRs, refresh the snapshot. Below 5% pause these PR polls too.
Conditional GETs reuse ETags in memory, and host quotas slow periodic reads below 20% and suspend backup polls
below 5%. Rate limits suspend GitHub reads for the affected host until the reset or retry time.
Failed refreshes retain the last successful snapshot and timestamp. Issue comment pages, read for mockup replies,
use conditional GETs and are skipped while an issue's timestamp is unchanged. Local plan state is read independently.

After a GitHub refresh, `server/flights.ts` lists origin heads and fetches missing commits by ID.
Local ref changes reuse those heads. `server/conflicts.ts` compares committed changes with the default branch,
using a temporary object directory for trial merges. Only pairs with shared files need a trial merge.
On GitHub refresh, a conflicting tip without an open PR can be verified as already merged by repository, branch,
head and default base. Local scans reuse that evidence only for the same tip. Leave uncertain conflicts active.
Issue bodies stay on the server. Start warns on exact paths tracked on the default branch.
Fix conflict uses the existing Resume action with quoted branch and file names in its context. `conflict.ts` alone decides which
conflicts need the owner: those of a pull request that `server/conflictFix.ts` does not take. Two open branches that conflict only
with each other ask for nothing, as either can still merge.

Agent sessions come from the agent-events hook's files in `events/sessions/`, one per session, merged with
`claude agents --json --all` (read at most every 15 seconds). A `finished` or `waiting` line refreshes that
session's repository, coalescing GitHub reads within two minutes while updating local Git state immediately.
Sessions are grouped Needs input, Working, Inactive, Completed, newest first. A hook line whose ID `claude agents` does not list
joins the one listed agent in its folder when both are alone there. Sessions of one `<repo>-<issue>` agent on one host are one
row, the newest; older ones stay only while they need the owner or a terminal holds them.
An ended session leaves the page 24 hours after its end once its issue is not open any more, and any other after 7 days, also while `claude agents`
still lists it (`outdated`). One on an open issue that the owner's next message can go on in stays, and so does a listed one while its repo's issues are not read. `Sessions.list` leaves
them out; Clean up and actions still know them. Those that left with their issue are stored as cleared, as only `claude agents` tells a session's issue.
`Refresh.working({ repo, host })` says whether a repository or CLI has a session working,
as of the last scan.

The setup pane (`server/setup.ts`) compares each repo with the templates in this checkout's
`plugins/py-flow/`. It reads the files at the main branch's commit with `rev-parse`, `symbolic-ref`,
`ls-tree` and `cat-file` only, fsmonitor off, plus `enabledPlugins` from the user's `settings.json` and the
checkout's `.claude/settings.local.json`. It is kept in memory and read again when the commit, the templates or
those settings change.
Sample repos go through the same analyzer from in-memory files. A preview's `/?open=<path>` opens a screen
address, which a screenshot step names as `path`.

## What an agent waits on

`waits.ts` alone decides whether an agent waits on work it launched, stalled, is idle or can't be told. `merge()` gives an agent whose
turn is over but whose work runs the state `working`, so everything that asks for a working session follows. Only what also
looks at agents that wait for the owner needs `hasWork`.

| Source | Authoritative for |
|---|---|
| Hook lines | When a turn began or ended. `finished` also has `tasks`, what was in flight then, and `crons` |
| Claude's transcript (`server/launches.ts`) | Description, start, end and result of each launch |
| `<session>/subagents/agent-<id>.jsonl` and `.meta.json` | Last activity, kind, and an end without a notice |
| `claude agents`, only when read after the last hook line | Whether the process exists, anything is in flight and the agent needs the owner (`state: blocked`) |
| Codex app-server (`server/threads.ts`) | All of it, for threads the dashboard follows |

- `claude agents` stays `busy` after a turn until the last subagent and command ended (Claude Code 2.1.357). A read that says
  `idle` ends those, but says nothing about monitors and other kinds. A `busy` agent is never idle or stalled.
- Claude Code sets `state` to `blocked` within a second of a turn that ended with a request, such as a step only the owner can do (2.1.358). No
  hook tells of it. With a process the row also has a `status`, `idle` or `busy`; without one `blocked` is all it has, and `claude stop`
  still clears it. It can also be set in a turn, so only a read from `SETTLE` (5 s) after the
  turn on counts, and `agentStops.ts` stops no Claude agent before that. `state: done` is the opposite (`complete`), read under the same rule. A blocked session has the phase `blocked`, also while its work runs
  and when its PR merged or its issue closed before the turn ended. Its PR merging or closing after that counts as the answer.
- The owner's Dismiss (`merge` in `server/sessions.ts`) takes `blocked` off the row. One without a process then counts as `done`. No
  Resume, cache warning or stall takes the request's place. It holds until a later end of a turn: the hook line's, or without one the
  process's start or the read that saw the agent ask anew. Such an agent's turn can go unnoticed while the dashboard is closed, and
  when it begins and ends between two reads.
  `claude agents` lists a blocked agent for longer than dismissals are kept, so `Dismissed.holds` renews it. Clean up still takes the
  agent as one that may run.
- A `finished` line without `tasks` (an older hook) leaves it to the transcript. A transcript that can't be read means "can't tell".
- Claude's service restarts a session whose process was lost, with a `started` line of source `resume` and without a turn. The
  work it ran is then recorded as stopped, so that agent stalls. Only a `working` line begins a turn.
- A `finished` line can also name workflows, monitors and other kinds. Only their notice or the end of the process ends them.
- A plan or code review lasts after the turn as long as a subagent started since its note, one named after a review if there is any.
- After the turn a subagent can ask the owner. `overAt` keeps the end of the turn meanwhile. The agent shows as `busy` with the prompt
  open as well, so only a prompt whose file was seen in `asks/` is known to be answered once that is gone. For any other the next hook line tells.
  An MCP elicitation, for one, has no file.
- A message can run a finished subagent again under the same ID. Its end then names the tool call that sent the message.
- `GRACE` (60 s) is how long an ended wait may take to start a turn: 99 of 100 did within 3 minutes, 95 within 7 seconds.
  `QUIET` (15 min) only marks a subagent, as a command it waits for can take 10 minutes.
- Doubt counts as running for anything automatic. A dev server left in the background so holds branch updates, CI fixes and the stop
  after a merge until it ends.
- Codex reports the end of commands and subagents on the parent thread, also after its turn (0.180). In a turn its commands are not
  listed, as nothing tells which ones the turn waits for. A subagent's own thread tells that it is over, the parent thread how. After a
  reconnection `thread/read` tells which still work; one without an answer counts as running and is asked again, unless Codex answers with an error three times.
- Descriptions and commands go to the page only, as what agents ask does (see Answering agents).

## Starting agents

`server/starts.ts` calls py-flow's launcher through gh-status's `coding()`, with its preview and key checks.
Never build an agent command here. Agents start in the main checkout and are named
`<repo>-<issue>`, which tells the dashboard their issue. Claude runs as a background session of its own
service and outlives the dashboard. Codex runs on the local Codex daemon. Start it with
`codex app-server daemon start` and connect via `codex app-server proxy`. The dashboard bridges one private
WebSocket handshake on loopback to the proxy, then closes the listener. Open terminal uses
`codex resume --remote unix:// <id>` to join that same thread. Keep the current turn, subscriptions and
pending approvals intact. Only Stop or confirmed shutdown interrupts work. The first Ctrl+C names running
Codex agents without terminals and a second one within 10 seconds stops them. Joined threads stay with the daemon.

A session without an issue goes through py-flow's `pr-flow session` and gh-status's `session()`. `/api/session-start` takes an optional
`model` and `effort`; without them each CLI uses its own. `server/models.ts` reads what each CLI offers (Claude's `initialize` control request, Codex's
`model/list`) hourly, after a version change and 5 minutes after a failure, never during an update. With a list, a model or effort that is not in it
is a 409; without one the CLI decides, and Claude reports a bad model only inside the turn. Both CLIs keep the choice for later turns, so replies pass
none. An empty session with a choice has a file `~/.dev-mods/choices/<host>-<id>.json` (Claude's short ID), which its first message reads and Stop removes.
The launcher (`STANDING` in py-flow's `launch.py`, 0.38) gives each such session standing instructions: create an issue for a change and start it without
asking, only the first of several. A request to create an issue starts it too, unless it says not to. They go beside the prompt, as Claude's `--append-system-prompt` and as Codex's `developerInstructions`, which
take the place of `developer_instructions` in the owner's Codex config. The prompt itself stays as typed.
Such a session is named `<repo>: <start of the prompt>`. The colon tells it from an issue's agent: `titleOf` in `server/sessions.ts`
makes it the row's title, and the branch of the main checkout never gives it an issue. A successful `pr-flow start` links it to that issue
even from the main checkout. The `in-work` note's filename is the SHA-256 of UTF-8 `<lowercase repo slug>:in-work:<host>:<session ID>`
plus `.json`. The latest start in that session wins. An actual worktree takes precedence. The session keeps its title so a merged PR
does not stop it right away, only once it is complete (see Stopping agents). The name has the owner's words, so `server/names.ts` takes them out for `events/` and the
console; a rejoined Codex thread gets its title back from Codex, and an ended one is only a "Codex session".
Without a prompt the name is `<repo>: New session`, which the launcher gives to no other one. While its hook lines show no turn it is `blank`. Claude keeps nothing
of such a session, so `claude --resume` crashes on it (2.1.358). Its first message therefore starts a new session, and only then the empty one is stopped.
Codex takes the same way. An empty session that is over has no row, and an empty Codex thread
does not outlast the connection. Without hook lines nothing tells whether such a session was used, so only Open terminal is offered.

`server/ciFix.ts` makes the automatic CI fixes; only `liveTools` creates it, so samples and previews start nothing.
On each scan, a failed Actions run on the head of an open PR tied to one issue starts Resume with the workflow and run
in its context. It waits while the issue's agent works or waits for the owner or a run on the head is unfinished, and
leaves forks and PRs labeled `ci:manual` alone. There is one start per head and `ci.attempts` per PR, counted from
`~/.dev-mods/ci/<host>/<owner>/<name>.jsonl`. Before a start it reads the PR and `claude agents` again.

`server/conflictFix.ts` resolves merge conflicts the same way: on each scan it resumes the agent of a PR whose published head
conflicts with its base, once per head and `conflicts.attempts` times per PR, counted from
`~/.dev-mods/conflicts/<host>/<owner>/<name>.jsonl`. The agent merges the base in and resolves; the dashboard never edits code. The merge
order keeps the work small: when two PRs also conflict with each other, one that merges by itself goes first, else the older one that is
being resolved, for at most an hour. It also waits for the usage limits that hold a batch. `ci:manual` leaves a conflict to the owner too.

Leave sandbox settings and approval decisions to Codex and the owner. The dashboard only passes on what the owner clicks: it never
answers by itself, offers no "always allow" and shows a call in full or not at all.

`auto.ts` is the one rule behind Auto, for the page and the batches: the CLI with the highest of the lowest percents left, where a window that
resets within 30 minutes counts as full, within 5 points the owner's last manual choice stays, and a reading older than 15 minutes counts as
unknown and loses to a known one. It is plain code: no agent or model decides. The browser keeps `dashboard.agentAuto` beside
`dashboard.agent`, the last manual choice. The page sends the CLI it named on the button. The automatic CI and conflict fixes ignore Auto
and stay with the CLI that worked the issue. Antigravity joins once it can start agents.

## Live transcripts

`server/transcript.ts` turns a line of either CLI's transcript into what the page shows and follows the end of the file; it only reads, so it
costs no model call. `web/src/Transcript.tsx` shows it.

- The path comes from the session that the dashboard knows, never from the request, and never goes to the page, in an error neither.
- What it holds goes only to the page that asked, never into the state, `events/`, the activity file, an Inbox item or the console.
- Leave out thinking, system reminders, and lines that a CLI marks as its own or a subagent's. An unknown kind of line is left out too.
- An entry's key is the place of its line in the file, so it stays the same however much is read.

## Answering agents

A session lists what it waits for in `asks`, and `replies` says that its turn is over and the owner's next message can go on in it.
What agents ask and say goes to the page only: never to `events/`, the activity file, an Inbox item or the console.

- Claude: agent-events' `ask.py` hook offers each prompt of a background session as a file in `asks/`, and `server/asks.ts` hands it the
  answer. The terminal's own dialog stays open beside it, and the first answer counts. An answer the hook did not take is withdrawn.
  A file not touched for a while belongs to a hook that is gone. A prompt is over for good once `claude agents`, asked again before
  each answer, says that its agent no longer waits. A subagent's prompt (`sub`) shows as `busy` there (Claude Code 2.1.357), so for
  that one only the subagent's transcript tells, once the call has its result. `asks/` is as private as the token, and no protection against
  programs that run as the owner.
- Codex: `server/threads.ts` keeps the app-server's approval and question requests open until the owner answers here or in a terminal.
  Codex 0.180 also sends `request_user_input_async` questions as completed `agentMessage` items while the turn keeps working.
  The page answers with `turn/steer` for that turn. The text names each question, as several messages can be open, and the reply is tagged
  with the message's ID. A terminal's `userMessage` has no such tag, so it clears the turn's open async questions; the reason for a denial has its own
  tag. Rejoining replays the running turn's messages, and `claims` keeps what the page answered closed. Only a refusal by Codex opens it again.
  Such a session has `works`, which `hasWork` reads: it needs the owner, but nothing may cut off its turn.
  A command that asks for wider access than the sandbox stays in the terminal. The server may leave that field out for this client,
  so look again before turning on Codex's `exec_permission_approvals`, which is off by default in 0.180.
- A reply to Claude is `claude stop <short>` and then `claude --bg --resume <id> -- <text>`, which keeps the session, its name and its
  settings. Without the stop, Claude Code starts a copy; one that starts anyway is stopped. A reply to Codex starts a turn.
  Both commands run without the inherited login and session variables (`agentEnv`), as a new session does.
- An open terminal does not stand in the way. The stop ends `claude attach`, so the dashboard opens the terminal again after the resume; what was
  typed there but not sent is lost. Codex shows the new turn in its terminal by itself, and an ended Codex thread that is opened in a terminal is
  followed again (`handOver`).
- Neither CLI tells of an open terminal, so `Agents.terminals()` looks for `claude attach` and `codex resume` in the process list (about
  0.5 s), only when a message or an automatic stop needs it. Never remember it: the owner closes the window without a word. An agent opened
  from the list of `claude agents` does not show there, so while that list is open no Claude agent is stopped automatically. Codex's `terminal` flag only says that one joined at some time.
- `Agents.reply` asks `claude agents` again first and refuses when the session went on or another agent works on the
  issue. The stop's own hook line and the new turn's are ordinary ones, so nothing else needs to know of a reply.
- `server/messages.ts` reads the last message from the end of the transcript, for sessions that take a reply or whose turn is over.
- `server/mockups.ts` shows PNG images of the issue's own repository at a full commit ID, read through the API. It posts the decision with a
  hidden marker, so that a second try after a failed reply posts nothing twice.

## Reviews

- The diff is GitHub's own (`pulls/{n}/files`), never local git's, because GitHub takes a comment only on a line of its patch. `diff.ts`
  reads the patches and follows lines, for the server and the page.
- A draft is a file in `~/.dev-mods/reviews/<host>/<owner>/<name>/<pr>.json`. One `Reviews` in `server/reviews.ts` is its only writer: the
  page sends one change at a time, and it counts only once the file is written. A file that can't be read is never
  overwritten; Discard moves it aside. `state.repos[].reviews` tells the pages of a change by its `rev`.
- A comment keeps the commit and line it was written on. Each read of the diff finds its line on the newest head again, and one that is not certain
  is lost, never guessed. Lost ones go into the review's summary with their file and line.
- Sending posts one Comment review through `gh api` on the repository's own host, with the draft's ID in a hidden mark. The draft is
  locked before the request. Without a clear answer it stays locked until the PR's reviews show the mark, or a minute has passed
  without it, so a review is neither lost nor posted twice.
- `review.ts` decides how the agent learns of it, for the page and the server alike: not during a turn, then as a reply in its session, or
  with a new start. The text only names the review's address; the agent reads the comments from GitHub.
- Comments go to the page and to GitHub only: never to the state, `events/`, the activity file, an Inbox item or the console. Sample mode
  keeps drafts in memory and posts nothing.

## Shared files

`server/shares.ts` keeps copies of what the owner drops, in `shares/<id>/files/<n>/<name>`, as a browser gives a page no paths. The page
only ever sends an ID. The limits and the names both sides refuse are in `shares.ts`.

- A drop is stored completely or not at all. An ID in use (an upload, a removal, a send, the sweep) refuses the second one.
- `Agents` wraps a start, reply or answer in `Shares.use`. It writes `sent` to `share.json` before the send. A 4xx takes that back;
  a 5xx does not, as the CLI may have got the message. A start names one folder and no file, a reply or answer lists the items.
- The sweep, at start and every hour, removes a share 14 days after `sent`, or a day after its last upload when it was never sent. An
  unreadable `share.json` counts as sent. Every use of an ID goes through `folder()`, which refuses anything but plain folders: never
  build a path to delete from a request or a record, and never follow a link.
- The folder is closed to other accounts. On Windows, Codex runs commands as accounts in the group `CodexSandboxUsers`, which therefore
  may read it; Node's `mode` does nothing there. Never loosen a sandbox or approval setting for shared files, or add `--add-dir`.
- Claude reads the copies without asking in the `auto` permission mode. In others the prompt shows on the row. With the owner's own
  `permissions.blockReadsOutsideWorkingDirectories` it can't read them.
- File names and contents go to no log, event, activity line or Inbox item. File system errors hold paths, so only their code is shown.
- Windows paths over 260 characters are stored, but some programs can't open them.
- `web/src/files.ts` holds the page's lists, one per row (`issueKey`), outside React.

## Dictation

`web/src/dictation.ts` records with MediaRecorder, has the browser decode it at 16 kHz and sends a WAV. `server/voice.ts` runs `whisper-cli` on
it. `voice.ts` holds the limits of both. Text boxes of several lines are `TextBox` (`web/src/Dictate.tsx`), which has the button.

- Speech goes to `whisper-cli` on this machine only, and what was said to the page only: never to a log, event or activity line. The words are
  not sent on and no model cleans them up.
- The recording is a file in `voice/` while `whisper-cli` reads it. The folder is emptied at start, for what a crash left. Only the
  page's own WAV layout is accepted, so that no other format reaches the parsers of `whisper-cli`.
- The page closing the request stops `whisper-cli`. The page has one dictation at a time, outside React, and it ends with its box.
- What sends a box is off while `useDictating` says that words are on their way.
- The dashboard installs neither `whisper-cli` nor a model. Update says how, for the machine that the dashboard runs on.
- Browsers offer the microphone on HTTPS and localhost only.

## Updating itself

Update all (`/api/update` without `tool`) also pulls dev-mods and replaces the running dashboard. The daily run and the update of one CLI do neither.

- `just dash` runs `server/supervisor.ts`, which keeps the terminal and forks the dashboard. A sample runs without it.
- The supervisor stays as old as the terminal, so never change its messages: `{ handoff? }` down, `{ next }` up. A change to the supervisor
  itself counts only after `just dash` is started again.
- The port, the token and whether phone access is on go from one dashboard to the next over that pipe, never in a file, an argument or the environment.
- `git pull --ff-only` runs on main only. When it or the build fails, the CLIs and plugins are updated all the same and the old dashboard goes on.
  The page is built before the old dashboard stops. The result is a line with `"tool": "dev-mods"` in `updates.jsonl`.
- `Threads.leave()` lets go of the Codex agents without stopping them, and the next dashboard rejoins them. Only a real stop calls `close()`.
- What lives in memory only and must not be cut off, such as a Merge ready run, belongs in `waits` in `start.ts`.
- `state.page` is the fingerprint of the page's build. A page that sees another one reloads.

## Phone access

`just dash --tailscale`, or the `remote` setting, publishes the dashboard on the owner's tailnet for paired phones. `server/remote.ts` holds the
pairing, `server/devices.ts` the phones, `server/tailscale.ts` the route and `server/pairPage.ts` the page of an unpaired browser.

- Whether a request is remote is decided by its listener, never by a header. The Tailscale route points only to a second listener on
  127.0.0.1, where everything else needs a device cookie, files too. The main listener refuses whatever a proxy passed on. Never bind another interface, use Funnel or
  point a route to the main port.
- An unpaired browser gets `/pair`, `POST /api/pair` and the files in `SHORTCUT`, nothing else. Those are the manifest and icons for the home
  screen, which a browser reads without its cookies, so nothing private goes into them. A new route needs no check of its own for that; one that only the
  desktop may use goes into `LOCAL` in `remote.ts`.
- Other machines of a tailnet are the same site, so `SameSite=Strict` does not stop their pages. `Origin` and `Sec-Fetch-Site` do.
- The code is in the link's fragment, so a link preview neither sees nor uses it. Codes, links and tokens go to no log and not into the state.
- `tailscale serve` runs in the foreground as a child. tailscaled drops that route with the process and refuses it when port 443 is taken, so
  the owner's own configuration stays as it is. Never run `serve off`, `serve reset` or `--bg`. `remote/route.json` names the process. Each start that takes the
  lock ends one that a crash left, when its start time matches, and only names one that it can't tell apart. Signal the child only while it runs.
- `devices.json` is `{"v": 1, "devices": [{id, name, hash, added, used}]}`. One that can't be read lets no phone in and is never overwritten.
- In the page, `token()` of `web/src/session.ts` is the only way to the write token. On a phone, `renew()` gets it before each connection.
- `ViewContext` of `web/src/phone.ts` says whether the window is `narrow`, which decides the layout, and whether the page is `away` from the
  computer, which decides what a row offers. The Home view of a phone stays in its `localStorage` and is never posted.
- Tests use `tests/fixtures/tailscale.mjs`, whose shapes come from the source of Tailscale 1.106.7. Tests and samples never run Tailscale.

## Plugin hooks in Codex threads

App-server threads run trusted plugin hooks, on Windows too (confirmed with Codex 0.179 for agent-events'
SessionStart and Stop and py-flow's PreToolUse). Codex skips
untrusted hooks. After each Codex plugin update, `setup/update.py` runs `setup/trust-hooks.ts` through the
same client to review the installed versions and verify new trust entries from a fresh server.

Threads append named lines to `events/sessions/`, as Codex has no hook for an end.
`terminal: true` records a terminal joining. On reconnection, rejoin named sessions still loaded by the daemon.
An update of Codex refuses connections, so `recover` tries again until it was answered about each of them.
Session paths never go to the page. Never call `claude rm`: it can delete a worktree. The one
exception is Clean up (below). The hook lines of a removed session stay, so Clean up also clears its row.

## Finished tasks and the next issue

Neither is stored. Each GitHub refresh reads the 50 closed issues and pull requests updated last in one conditional request;
`server/finished.ts` keeps the 3 closed or merged last. The list names no branch, so a pull request belongs to an issue by a closing word in its body or a title that starts with `#<n>`.

`server/links.ts` tells what an issue waits for (`blockers`), with the reads (`readLinks`) and rules (`waiting` in `batchOrder.ts`) of batches.
Links are read after the snapshot is shown, at most 50 issues per repository and refresh, and not below 5% of the quota: first of
those the list says have some and that were not read since its counts or their text changed, then again, by conditional requests, of those where it can't tell
(a line that names another repository, a host without counts). Until then, and when a read fails, the issue is `unsure` and never suggested. `web/src/next.ts` picks the issue on the page.

## Closed pull requests

Each GitHub refresh compares the open pull requests with the last list, in memory. One that left it and belongs to an issue
(it closes it, or its own branch is `issue/<n>-`) is read with `pulls/<n>` to tell merged from closed, again for five minutes while that still says open, and the newest
one per issue goes to `Place.closed`; nothing happens on the first snapshot, and a pull request that closed while the
dashboard was off is not seen. `classify` then gives that issue's sessions the phase `pr-closed` (Completed, "PR #n merged"
or "PR #n closed") unless a turn began after the close or another pull request is open. It never gives Resume or an Inbox item.

GitHub's list of open issues can be behind a merge, and the merge workflow closes the issue only after it. So for five minutes
after a merge was seen (`Remote.settling`), each refresh asks `issues/<n>` for the merged PR's issues that the list still holds and
leaves the closed ones out. While one is still shown, or it or the PR could not be read, the 30-second poll asks too and
refreshes once what is shown turns out wrong. An issue that is open stays listed; one that is closed is asked for as long as the list
holds it. These reads stop below 5% of the quota, and an issue that can't be read keeps its last answer,
which is forgotten once the list no longer holds it: listed again, it was reopened.

## Stopping agents

`server/agentStops.ts` stops agents by itself, through `Agents.act` (`claude stop` or `Threads.stop`), for one of two reasons:

- `pr-closed`: the agent's pull request closed. Once per session and pull request, as soon as its turn ended and Claude Code told whether it is
  `blocked`. Only for the issue's own agent: a session with a title and a Claude session not named `<repo>-<issue>` are left to the next rule.
- `complete`: nothing is left for the agent or the owner, for `COMPLETE` (5 min) after the turn. Once per turn. Claude Code must say `done`, no issue of
  it may be open and no pull request of its issue or branch, by lists read after the turn, nothing may run or be scheduled as far as can be told, and its last message must not ask anything
  near its end (`asksOwner`). Codex has nothing like `done`, and no message goes on in a thread that was let go, so there only the end of its issue counts.

Both leave alone `limited` sessions, anything with running work and what is open in a terminal, which is looked at again after a minute. In
doubt nothing is stopped. Everything is read again for each stop, inside the lock that replies
take too (`ready` of `Agents.act`), so that no message is cut off. Each attempt appends an `agent-stop` line (`via`, `host`, `issue` if any,
for `pr-closed` also `pr`, `branch` and `merged`, and `error` when it failed) to the activity file, without the session's title, as
that has the owner's words. Only `liveTools` creates it, so samples and previews stop nothing.
A stopped Claude session stays `done` in `claude agents`, so it keeps its last message and takes a reply, also when its issue is over. Only an
open issue (`unfinished`) keeps such a session on the page. A Codex thread that was let go takes none; Open terminal goes on in it.

## Branch updates and Merge ready

`server/keep.ts` merges the default branch into open PRs written by the signed-in account, also for Merge ready, never into forks, stacked PRs or
branches that conflict. The merge commit is built with `merge-tree` and `commit-tree`, so nothing moves until the last look
at a fresh `claude agents`, the worktree's HEAD and its status. Then it is pushed and the worktree fast-forwarded. The push
has a `--force-with-lease` on the old head, which the new commit descends from: it can't drop a commit, and a branch that
was deleted meanwhile is not created again. After the push everything is checked again before the worktree moves. A file that
only the worktree has, ignored ones included, holds the update when the default branch adds the same path. Never rebase, use `--no-verify` or move a branch under a working agent.
Branches without a local worktree go through GitHub's update-branch API.

The Merge button (`MergeReady.press`) checks in the merge's own turn whether the PR contains the default branch. One that doesn't
is updated as above: the merge workflow then merges a `merge:auto` PR, a run of that one PR a `merge:manual` one, and the owner any
other. It never updates a fork or someone else's branch.

`server/mergeReady.ts` keeps its runs in memory: one ends when the dashboard closes and never resumes by itself. A PR whose conflict
`ConflictFixer.takes` leaves the run, which goes on with the next: its new commit needs the owner's Merge again. It uses the
same update, and merges only a commit whose own checks passed. In its turn, right before the merge, it asks again for Stop,
working agents and the newest default branch. GitHub has no atomic check for the last one without strict branch protection,
so a push to it within about a second of the merge goes unnoticed. Updates and merges of a repository take turns
(`Refresh.serial`). Only `liveTools` creates both, so samples, previews and tests of `launch` never push or merge.

A held or failed update is logged too (`held`, `via: update`), once per pull request, commit and reason, also across restarts.
For 10 minutes after an update, the commit it replaced is left alone: GitHub was not read again yet.
`server/activity.ts` logs them, one `"v": 1` line each, in `~/.dev-mods/activity/<host>/<owner>/<name>.jsonl`.

## Batches

`server/batchOrder.ts` orders picked issues without any I/O: GitHub's blocked-by links, sub-issues (a parent waits for its
open parts, unless a part waits for the parent through links), lines that start with "Depends on" or "Blocked by", and then
pairs that name the same file on the default branch, as `namesPath` in `flights.ts` defines it. A loop or a link that can't be read
refuses the batch. An open issue outside the batch only warns: nothing waits for it. The order never changes after the start.

`server/batches.ts` keeps one batch per repository in `batches/<host>/<owner>/<name>.json`, replaced as a whole, until the next
one takes its place. Every scan first takes over what happened (an agent or pull request on an issue, whoever started it; how
an issue ended) and then starts the lowest issue that is free, one launch at a time per repository. An issue is free once
every one it waits for is `merged`: a pull request landed on the default branch. Closed without that, it asks the owner.

A launch asks for the sessions again and saves `starting` before it begins. After a crash that start is never repeated: an
agent or pull request makes it `started`, else it is `failed` after two minutes. Nothing starts on stale GitHub data, while the
host is paused, the Claude agents can't be listed (for a Codex batch too, unless Claude is off), the file can't be read or
written, settings.json is not valid or the CLI is off or being updated. A batch never retries or resumes an agent;
the owner's own start is taken over. A failing or conflicting pull request counts as running while `server/ciFix.ts` or `server/conflictFix.ts` works on it, which is why `start.ts` scans the fixes first. Only `liveTools` creates `Batches`.

Defer records a `deferred` timestamp on a stopped or failed job and its waiting descendants. They stay in batch history
and count toward completion without counting as merged. Other jobs and independent agent or PR requests continue.

`startLimits.ts` compares Usage windows with the machine thresholds. Before reserving a place and immediately before
launch, check the batch tool only. Wait for pending readings and for all windows above their thresholds to clear.
A batch started with Auto (`"auto": true` in `/api/batch` and the batch file, where `host` settles near ties) picks for each issue right before
its launch, among the CLIs under their thresholds first (`pickForBatch`). It waits for a known CLI rather than start one with unknown limits (one window in `unknown` is enough), and needs only one CLI that is on.
An expired reading counts as reset. A tool with no numbers can start. The next scan rechecks the wait, including
after a restart. Only the live view and Inbox carry the reason. Individual starts show usage and warn without blocking.

## Changes on main and Clean up

`/api/changes` (`folder`), `/api/commit` (`folder`, `head`, `files`, `message`, `secrets`) and `/api/push`
(`folder`, `head`) work on a main checkout that is on `main` and follows `origin/main`; anything else is a 409 with
the reason. `server/git.ts` passes the message and paths to git through files, commits only the named files and
refuses a moved HEAD or an unconfirmed secret file. Git that is killed leaves its `index.lock`, so whatever writes gets `WRITE` as its limit. Push fetches first, refuses a diverged main and never forces.

`/api/cleanup` with `folder` lists, and with `ids` also removes (`server/cleanup.ts`). Only branches whose PR merged
at their current head are removed: issue branches through py-flow's cleanup (`cleanupArgv`), others with
`git worktree remove` (no `--force`) and `git update-ref -d`. A dirty worktree, or one where a session may still run,
is never touched, and every check runs again right before each removal. Plain `claude rm <short id>` is allowed only
here, only for a stopped background Claude session whose working folder is the main checkout, and never with
`--discard-unpushed` or `--force-remove-worktree`.

## Agent CLIs

`server/agents.ts` has one adapter per CLI (find it and its version and install method, update it, list its dev-mods
plugins, read its limits). Adding a CLI is one adapter there, its `ToolId` in `types.ts`, and its plugin step in
`setup/update.py`. `server/codex.ts` is the only `codex app-server` client; reuse it through the Codex adapter.

`server/usage.ts` asks each enabled CLI's adapter for its limits, as windows of percent left (`server/limits.ts`
turns each CLI's report into them), every 5 minutes. It reads nothing while an update runs. Claude answers the Agent SDK's `get_usage`
request, sent to `claude -p` without a prompt or any settings: no tokens, hooks or transcript. `updateRunner` drops inherited
`CLAUDE_CODE_*` variables, as for agents: with `CLAUDE_CODE_OAUTH_TOKEN` it reports no limits. The request is experimental. When a
read fails, the last reading stays with its age and the error, and is tried again after 1, 2 and 4 minutes, then every 5. A window
missing from the answer (`expects` of the adapter) is named in `unknown`. Never read Claude's login token for this, nor
`~/.dev-mods/limits.json`: `setup/statusline.py` keeps it for the status lines, from the last answer of some session. `current()` is the in-process view. Home and Usage show the same bars (`web/src/Usage.tsx`), and the solar view its own.
Every 15 minutes it also counts each repo's tokens per issue over the last 7 days, running this checkout's
`plugins/py-flow/scripts/usage.py --json` in the repo, once per host.

The settings key `agents` holds `{"<id>": {"enabled": true}}`; an absent CLI is off, and the first run turns on those
found. `server/updates.ts` runs the daily job while the dashboard is open, 24 hours after the last full run, so a
missed day runs at start. It skips a CLI whose session is working and retries in an hour, never elevates and records
a lower version as a failure. Each CLI of a run appends a `"v": 1` line to `~/.dev-mods/updates.jsonl` (at the top of
the folder, not in a subfolder). `POST /api/update` takes an optional `tool`. Only the command line starts the job:
tests of `launch` and sample previews never run a CLI.

### Console windows on Windows

A console program started by a process without a console opens a window, unless it is started hidden (`windowsHide`,
`CREATE_NO_WINDOW`). Start background console commands hidden, and never detached: a detached process has no console for
its children. Windows meant for the owner (`server/terminal.ts`) and the browser start are the exceptions.

Run `agy usage --json` with `AGY_CLI_DISABLE_AUTO_UPDATE=true`, as the usage read does. Otherwise, when its last update
check is over 15 minutes old, it starts `agy --bg-updater` without a console, which runs `agy --version` in a window.
The daily job updates the CLI instead. The owner's own `agy usage` can probably still flash one.

Claude's background service and the Codex daemon run without a console by their own choice, so the dashboard can't give
them one. Both start hooks and tool calls hidden, so the hooks need no `uvw`. From Codex's source, not seen in the logs:
versions before 0.179 ran some Git commands unhidden (keep Codex current), and 0.179 still runs one check unhidden when
its own updater restarts the daemon, which has no workaround here.

## Checks

From the repository root:

    npm --prefix dashboard/web ci
    npm --prefix dashboard/web run typecheck
    npm --prefix dashboard/web run lint
    npm --prefix dashboard/web test
    npm --prefix dashboard/web run build
    node --test "dashboard/tests/*.test.ts"

The screenshot script reads py-flow's app record. Its step file is a JSON array of objects with
`name`, `width` and `height`, for example `[{"name":"repositories","width":1024,"height":768}]`.
It uses an installed Chrome or Edge with a disposable browser profile and emulates the size, as a window on Windows is never
narrower than about 500 pixels.
