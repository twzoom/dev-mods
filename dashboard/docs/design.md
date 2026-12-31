# Dashboard design

From the approved mockups for [#100](https://github.com/twzoom/dev-mods/issues/100). Every screen follows it.
The values live in `../web/src/tokens.ts`; a test checks that this file lists each one.

## Type

Inter (bundled, never fetched from the network): 13px body, 12px secondary, 22px page title.
Rows are 32px to 36px on a 4px grid, with 10px row padding. A phone has sizes of its own (see Phone).

## Colors

Dark is the default and only theme. All text, in controls too, meets 4.5:1 contrast.

| Use | Color |
| --- | --- |
| Page | #0f1011 |
| Panels | #141518 |
| Selected row | #1c1d21 |
| Borders (hairlines, no shadows) | #232428 and #2a2b30 |
| Primary text | #e7e7ea |
| Secondary text | #b9bac0 |
| Muted text | #9a9ba3 |
| Links | #a5abff |
| Accent: focus, primary button, counts | #5e6ad2 |
| Text on the accent | #ffffff |

The accent is below 4.5:1 on the dark surfaces, so it is only a fill, border or focus ring, never a text color.

| Status | Color |
| --- | --- |
| Passing and ready | #7cc4f2 |
| Running | #f0d36e |
| Failing and conflict | #f07a6a |
| Needs you or asking | #ff8ad8 |
| Update ready and changes on main | #c9a7ff |

| Tool | Color |
| --- | --- |
| Claude (orange is for Claude only) | #f0905a |
| Codex | #6fd1b0 |
| Antigravity | #7fb2ff |

| Diff | Color |
| --- | --- |
| Keyword | #c9a7ff |
| String | #9ed8b4 |
| Number | #f0c38a |
| Name | #9cc7ff |
| Comment | #9a9ba3 |
| Added line, its numbers | #14283a, #193349 |
| Deleted line, its numbers | #381d1c, #472422 |

Code is set 12px on 20px in Cascadia Mono, or the system's own code font.

## Shell

Sidebar: product name, a "Search or run…" button with a Ctrl K hint, then Home (the number of rows that need the owner, in the
accent, hidden at zero), Usage and Update. The sidebar stays in
view while a page scrolls. Below 720px wide it stacks above the content, and on a phone it is a bar at the bottom.

## Phone

From the approved mockups for [#115](https://github.com/twzoom/dev-mods/issues/115). A window up to 480px wide has the phone layout; the
largest phones are 440px wide. Text is 15px, secondary text 13px and what is typed 16px, below which iOS zooms in. Everything to tap
is at least 44px high; only links inside a sentence are smaller. No screen scrolls sideways, only Needs you does.

- The bar at the bottom is 58px high: Home with its count, Usage and Update, each an icon and its name. It leaves room for the
  phone's own line below it.
- Beside a title stand search and a ⋯ menu with what the desktop has as buttons. Home adds a funnel, which shows the filter;
  closing it clears it. A repo and a transcript have ‹, as the home-screen app has no back button.
- A ⋯ menu is a sheet at the bottom, headed by the row it belongs to and ended by Cancel. Questions stand at the bottom too, with
  two wide buttons and the desktop's words.
- Home shows List and Solar system as one wide switch above the usage bars, which stand two in a row. Each phone keeps its choice in its browser and begins with List.
- A row is a card with its actions as wide buttons. A repo's own buttons are in the ⋯ menu beside its name.
- Needs you is one line that scrolls sideways. Usage has two lines per issue.
- The solar scene fills the width, with the limits as one card below it that opens Usage. A planet's panel is below it, with the newest Inbox item, the main action and Open repo; planets and
  agent styles are picked on a wider screen.
- On a paired phone, and in a window this narrow, nothing opens a window on the computer: Transcript stands where Open terminal does, and
  Open transcript folder and Notifications are left out.

Added to the home screen it opens full screen as "dev-mods". Its icon is a planet in the accent with a ring and a magenta moon.

## Transcript

From the approved mockups for [#115](https://github.com/twzoom/dev-mods/issues/115). `/agents/<host>/<id>` shows what an agent says and does,
read only. The title is the row's, above it the repo and number that lead to the row, below it the agent, its status and "live", or
how long ago its turn ended. The desktop has Open terminal, Stop… and, when it no longer works, Open row beside the title; a phone has a line at the
bottom with the status and Stop… or Open row.

The newest messages and calls are at the end, where the page stays while new ones arrive. Further up nothing moves, and "↓ 3 new" leads
back to the end. "Show earlier" at the top reads on. The owner's own messages have the selected background. A call is one line: the tool, what it is about and
✓, ✗ or how long it runs. It opens to its input and result, cut after 4,000 characters each. Muted lines in the middle say that a
subagent ended or that the conversation was summarized. Thinking is left out.

Every screen shows when it last refreshed and the last error, if any.
When a GitHub host is rate limited, the header names the host and displays "GitHub limit reached, resumes at <time>".
The calls left per host are listed in Usage; the header names a host only below 20%, where the server slows its reads.

What an action did shows at the bottom right, wherever the page is scrolled. A note leaves after 8 seconds, a failure stays
until it is closed.

## Home

One screen to run all repos: see what is left of each limit, what needs the owner, what the agents do and what to start next,
without a filter or another screen. The header has the List and Solar system switch and "Notifications: on/off". The notifications
button asks the browser's permission the first time; the choice stays in that browser. In the solar view it also has New session and a
primary Start batch.

From top to bottom, the list has:

1. The bars of Usage, one column per CLI that is on, with two compact cards side by side. A reading older than 15 minutes adds "read 1h ago".
   A CLI without numbers says why. "Past usage" opens Usage.
2. The "Start with" Claude, Codex and Auto switch when both are on, which is kept in that browser, and a filter on repo, title and number. A
   filter opens what is folded. The name of a repo shows all of that repo.
3. Needs you: one button per row that needs the owner, with its repo, number and status. A click scrolls to the row and outlines it. When
   nothing does, it says "✓ Nothing needs you right now."
4. One card per repo, in the order of their names, so that a card stays in its place. Repos without work or open issues come last.
5. Elsewhere, for what belongs to no repo, such as a failed update. Hidden when empty.

A repo's card has:

| Part | Content |
|---|---|
| Head | The name (opens the repo), CI on main, changes on main, a running batch, the last activity, then New session, Start batch and Open repo. Merge ready from two ready pull requests on |
| Rows | What is under way: needs the owner, agents working, pull requests (ready ones first), then paused, each newest first |
| Next up | The last row: the suggested issue, why, and Start (see Next up). Without one the foot says what holds the others up |
| Foot | "3 more issues not started" and "Last finished: #11 …", which unfold. The issues that can start come first, the others say what they wait for. Finished has the last tasks, ended agents, "Clear 3 ended sessions" and a link to all closed issues on GitHub |

On Home the drop box of a row without files is one quiet line without a border.

`/list` is Home as a list, whatever view it opens with, and `/list?row=<key>` leads to a row. The addresses of the former tabs
and of Repos open it too.

A row is one piece of work: an issue with its agents, pull requests and what it asks of the owner. A pull request or session
without an issue, failing CI on main and a failed update are rows of their own. Every row has one stage, which decides its place:

| Stage | What it holds |
|---|---|
| Needs you | An Inbox item that is not being fixed, or an agent that needs input |
| Agents working | A session in a turn, or an automatic fix of CI or a conflict under way |
| Pull requests | An open pull request, ready ones first |
| Paused | In work without a working agent |
| Not started | Nobody works on it |
| Finished | Only sessions that are over |

## Rows

Home and a repo's screen use the same row: the status with a dot in its color, the number, the title (a link to GitHub),
its age and its buttons. Below the title are the agents in their tool color, each pull request with its merge state and reasons,
what an Inbox item says, the tier and labels. Below 1040px the row stacks.

After a turn, the agent's name is followed by what it waits on: "Waiting on reviewer, 4 min" (since the oldest running one
started, with "and 2 more" for the others), "Reviewer finished, its next turn should start", "Reviewer failed 3 min ago, but no
turn followed", "Not waiting on anything for 9 min", "Waiting on a scheduled wake-up" or "Can't tell whether it waits on anything".
A plugin's name in front of a subagent's is left out. An agent that waits for the owner says only that.

Below the details is a small list of what the agent launched: the subagents of its current or last turn and everything that still
runs, running ones first. Each has its state and time, its kind and its short description. A running subagent without activity for
15 minutes adds "last active 16 min ago" in asking pink. Without entries there is no list.

The next step is the first button, filled only when the row needs the owner:

| Status | Main button |
|---|---|
| Waiting for permission, Asking a question | In the row's form (see Answering an agent), otherwise Open terminal |
| Waiting for you, Waiting to resume, Stalled, Cache running out | Continue, or Open terminal when the agent takes no message |
| Mockups to review | Review mockups |
| Review sent | Resume, which points the agent at the review (see Review) |
| Ready to merge | Merge (asks first) |
| CI failing | Open run, or Open PR without a run link |
| Conflict | Fix conflict for a linked issue, otherwise compare on GitHub, inspect locally or Open PR |
| Batch needs you | Start or Resume when available, Defer… for a stopped job, Stop batch… for the whole batch |
| Update failed | Open Update |
| Not started, Paused | Start, Resume |

Conflicting branch tips that already merged appear under Already merged on the repo screen, with a link to the PR
and a way to review the branches. They leave Needs you until the branch changes or a new PR opens.

While an agent works, its Transcript (the live view) is a button on the row, else it is in the ⋯ menu. Stop (asks first), Open transcript folder, a Codex session's Dismiss and the terminals of further agents are in the row's ⋯ menu, which names
the agent when there is more than one. A row that needs the owner but has no button of its own offers Open repo.

A row with an agent that is Waiting for you after its turn has Dismiss beside its other buttons, also without a process and
whether the issue is open or closed. It is one of the two ways to finish such a request, the other being a message, so it is
not in the ⋯ menu. It sends the agent nothing and keeps its conversation.

Every agent row offers Dismiss, so that none can get stuck, also when Stop fails. Unless it dismisses a request (above), it takes
the row off the page until something happens in that agent, and stops nothing. It is a button on a row under Needs you whose
agent has no Stop, else it is in the ⋯ menu.
Start on an issue whose only agent was dismissed and may still work asks first: "A dismissed agent may still work on #12. Start
another one anyway?"

Every pull request has a Review button after Merge, or "Continue review · 2" with a draft, which the details also name. "Dismiss
review" in the ⋯ menu drops a sent review that the agent need not be told of.

## Review

From the approved mockups for [#118](https://github.com/twzoom/dev-mods/issues/118). `/repos/<folder>/pulls/<number>` shows a pull
request's diff. Above the title are the repo, a link, and the number; the totals add the branches, the short commit, the files and
the changed lines. The header's buttons are Open on GitHub, Discard draft… (asks first) and a primary Send review with the number of
comments, disabled without any.

On the left, in view while the page scrolls, is the list of files: a ✓ on viewed ones, which are also muted, the name over its
folder, and the changed lines or, in the accent, the number of comments. A click scrolls to the file; the one being read is selected.

Each file is a panel: a fold button, its path ("old → new" when renamed), its number of comments, the changed lines and a Viewed
checkbox. Ticking it folds the file; a file that changes later opens again. Hunks have both line numbers and the sign. A line that
takes a comment is outlined under the mouse and has a "+" button in the accent, also on focus. A file of more than 1,000 lines
starts as "Show 3,024 lines". One without lines says why, and links to GitHub.

A click on a line opens a comment box below it. Ctrl Enter or Add comment adds the comment to the draft, which stays below its line on
the page color with an accent edge, and Edit and Remove. What is typed stays when it is refused. After a push a bar in asking pink says
"This PR has 1 new commit since you started your draft. 2 comments kept their line, 1 lost it." A comment that lost its line stands
at the top of its file with an asking edge, the old line, and that it goes into the summary.

Send review opens a wide dialog: the host and the account, every comment with its file and line, and an optional summary. Afterwards the
repo's screen opens with "Review with 3 comments sent to PR #8". The row then says "Your review with 3 comments waits for the
agent", or "waits until Claude's turn ends" without a button. A draft whose pull request closed is listed below the pull requests.

## Answering an agent

An agent that waits is answered below its row, in a panel on the page color that lines up with the title. The answer goes to the
same session, also while a terminal is open on it. Open terminal stays beside it as a second choice.

| Panel | Content | Buttons |
|---|---|---|
| Question | Each question with its options as radio buttons or checkboxes, own words and a drop box | Send, once every question has an answer or files |
| Permission | The tool, why, and the whole call in a box that scrolls | Allow once, Deny with an optional reason |
| Last message | What the agent said last, scrolled to its end, a reply box and a drop box | Continue, which sends "Proceed.", and Reply |

A question or permission is always open. The last message is open when the row waits for that agent, and otherwise folded under
"Last message of Claude", also for an agent whose idle process ended; if its cache has expired, that stands beside Continue. Typed text and dropped files turn Continue off, so that they are not lost. It is
also not offered while mockups wait, as that decision belongs on the issue. What is typed or picked stays until it is sent, also
when the row moves. A new permission ignores clicks for a moment, as one may be meant for the prompt before it.

Claude's next turn begins in a new process. So while its subagents or commands run, Continue and Reply first ask, naming what
that ends, and the mockup dialog says it above its buttons. A terminal open on it closes and opens again with the new turn. Stop names it too. Codex goes on beside its work, so only Stop says it.

There is no "always allow". A call too long to show in full, a plan's approval and a session without these controls (started in a
terminal, or by a Codex this dashboard does not follow) have only Open terminal.

Review mockups opens a dialog with the images of the latest Mockups comment, a comment box, Request changes (needs words) and
Approve. When newer mockups were posted meanwhile, nothing is sent and the dialog shows them. The dashboard posts the decision
on the issue and closes the dialog even if the agent cannot take a message. It tells the owner whether the agent was notified.

## Sharing files

A drop box is a strip with a dashed border: "Drop files or folders", Choose files and Choose folder. The border takes the accent while
files are over it. Below stand the files, one per line with name, size and Remove, a folder with its file count, then what was left out
(muted) and what went wrong (failing color). "Copying…" shows while files are on their way, and what would send them is off until then.

| Where | When | The files go with |
|---|---|---|
| Below the row | It offers Start or Resume | The start |
| Below the row | Its agent is in a turn or waits for its own work, and can be answered here | The next reply or answer; the box says that they are held, or, while the agent waits for its own work, that they go with the next reply |
| Reply box | The agent's turn ended | Reply, also without words |
| Under a question | It takes own words | The answer, beside a pick or own words, or as the answer |

A row has one set of files, whichever of its boxes shows it; the first question with own words has it too, and further questions have
their own. It stays until it is sent, also when the row moves or the send fails. A reload empties it, as it does typed text. A drop
anywhere on a row with a box counts for that box, and a drop beside every box does nothing. A question that takes only its options has
no box and says that the files stay. Fix conflict, a batch and an automatic fix never take files.

## Dictating

A text box of several lines (a reply, the commit message, the comment on mockups, a review's comments and summary) has a small Dictate button with a microphone below it,
when the machine has whisper-cli and a model and the browser can record. Otherwise the button is left out and Update says what is missing.

| Phase | Shown below the box |
|---|---|
| Waiting for the browser's permission | Cancel dictation, "Waiting for the microphone…" |
| Recording | Stop, Cancel dictation, "Recording 0:12 of 5:00" in the running color. It stops by itself at 5 minutes |
| Being written down | Cancel dictation, "Writing it down…" |
| Failed | Why, in the failing color, and Try again and Discard recording while the recording is still there |

The words go in at the cursor, or at the end of a box nobody was in, and wait there for the owner to send them. Esc cancels the
dictation and nothing else. Meanwhile the box's own send buttons and the other Dictate buttons are off.

## Agents

Sessions show on their issue's row (see Rows). The group below is the session's own, which decides the row's section and color. A Codex session this dashboard did not start adds "start and stop only", as
Codex reports nothing else for it and it never shows as waiting.

A Codex session's Dismiss is for those sessions, as nothing tells when they close. It moves the row to
Finished without stopping Codex; new activity brings the row back.
For a live Codex session, the title of Open terminal explains that joining keeps the current turn running.

An ended session leaves the page by itself: a day after its end when its issue is finished, else after a week. One on an open issue that can go on stays.

An agent that is complete stops by itself five minutes after its turn: it asked nothing, nothing it launched runs, its issue and pull
request are over, or it had none, and no terminal is open on it. Its row moves to Finished, where a Claude agent keeps its last
message and takes a reply. Activity says "Stopped Claude: complete, with nothing left for you".

"Clear 3 ended sessions", below Finished and in the head of Elsewhere, hides them at once and without asking, as it deletes nothing; new activity brings a session back.
Sessions in a terminal are left out. A session that Clean up… removed is gone from the page right away.

| Status | Group and color | When shown | Owner needed |
|---|---|---|---|
| Working | Working, running | Starting or running a turn, or its turn is over and what it launched still runs or ended less than a minute ago, also with a PR open | No |
| Plan review | Working, running | The plan reviewer is active, also over a later turn. After a turn it is over with its reviewer, whatever else runs | No |
| Code review | Working, running | The same for the code reviewer | No |
| Fixing CI | Working, running | The dashboard resumed it for a failed run on its PR, current turn | No |
| Resolving conflict | Working, running | The dashboard resumed it for a conflict of its PR, current turn | No |
| Waiting for permission / Asking a question | Needs input, asking | Actual approval or input request | Yes |
| Waiting for you | Needs input, asking | Claude ended its turn with something that only the owner can do, such as a deploy. Also with a PR open, while something it launched still runs, without a process, and when its PR merged or its issue closed before the turn ended | Yes |
| Mockup review | Needs input, asking | Current mockup post awaits an owner reply | Yes |
| Stalled | Needs input, asking | What it waited on finished, failed, stopped or is gone, nothing else runs and no turn followed within a minute. Also when its process ended meanwhile, while the session can go on and no newer one is on the issue | Yes, continue |
| Idle | Needs input, asking | Confirmed idle, open issue, resumable session, no other phase | Yes, resume |
| Idle | Inactive, muted | Finished or interrupted turn without a confirmed resume request, or a scheduled wake-up will start the next one | No |
| Idle, PR open | Inactive, muted | A request of Claude that the owner dismissed, with the issue still open. No Resume, cache warning or stall takes its place | No |
| PR open | Inactive, muted | Matched open PR, absent an explicit ask or active review | PR's own items |
| PR merged / PR closed | Completed, muted | The issue's pull request closed after the current turn began, or after it ended for an agent that was waiting for you; the dashboard stops the agent once no terminal is open on it | No |
| Activity unknown | Inactive, muted | Limited Codex session without current turn evidence | No |
| Done | Completed, muted | Issue closed, or its PR merged before the dashboard saw it close | No |
| Session ended / Moved to terminal | Completed, muted | Host ended or handed off session | No |

Open terminal, Stop, Open transcript folder and Dismiss depend on the host's actual session state and available controls.
Done may retain those controls while the agent is alive. Cleanup continues to protect live sessions. A repo offers no Work or Resume
button, and starts no second agent, while a session on the issue has not ended.

Resume is asked once per issue, on its newest idle session, and not while another session on it works, waits or
is in review.

## Starting agents

Each issue has a Start button, or Resume for an issue in work. One click starts a background agent.
While an agent is working, needs you, idle or has a PR open, its row shows the agent's state instead of the button. An issue without a clear model label starts
with the balanced tier. Start asks first if branch checks are incomplete or the issue names files another branch
changes, listing the known paths and branches.

New session on a repo's card or screen, in the solar view and in the command palette starts an agent without an issue, for a question, a chore or feedback
that should become an issue. The solar view and the palette ask for the repo first. The dialog has the Claude and Codex switch when both are on,
starting from the browser's choice (or Auto's pick) without changing it, a Model and an Effort list, what each has left, an optional prompt with dictation, a drop box, and a
line that names the model and effort used. Both lists start with Default, the CLI's own. Effort has only the levels of the chosen model, or with Default
those that every listed model takes, and goes back to Default when it no longer fits. The last started choice is preselected, per CLI in this browser. While a CLI's
models are being read or could not be read, only Default is there, a line says why, and Start still works. What was typed and dropped stays after a failure and when the dialog closes. The row has the start of the
prompt as its title. Without a prompt it is titled "New session" with the status Ready, and its open reply box says "Claude is ready for
your first message." and has Send instead of Reply and Continue. After a turn it is under Paused, as other sessions without an issue.
A prompt that asks for a change becomes an issue, and the agent starts it without asking. When it becomes several, the agent starts the first one.
A prompt that asks to create an issue starts it too, unless it says not to, such as "don't start it".
Open questions for the owner come first. A question gets only an answer, and what the prompt says otherwise goes first.
Filing an issue leaves the session on its own row. When it starts work on the issue, the two share the issue's row on Home and in the repo.

Rows with Start or Resume show the chosen tool’s percent used. Above a machine threshold the text turns asking pink
and names the threshold. The start still takes one click. A batch card’s individual Start uses the batch tool,
or in a batch with Auto the one that Auto picks now, which the button names.

The repo screen and the New session dialog list what each CLI has left, one line per CLI with its name in its tool color:
"Claude 5-hour 8% left, resets 4:40 PM · weekly 70% left". Only a window under 25% names its reset; the hover title has all of them.
A reading older than 15 minutes adds "read 1h ago".

With Auto on, Start and Resume name the CLI they will start ("Start · Codex") and their hover title says why, such as
"Auto: most room (Claude 8%, Codex 60% left)." When every CLI has under 10% left, the button adds "· low" and the title says
"both low; Codex resets first at 4:40 PM".

## Batch

From the approved mockups for [#109](https://github.com/twzoom/dev-mods/issues/109). Start batch on a repo's card opens that
repo to pick issues; in the solar view and the command palette it asks for the repo first. The Not started head of a repo has the same button, disabled while a batch runs there. It turns
Start and Resume into checkboxes, also under Pull requests and In work, with a bar that counts the picked issues, Pick all and Start batch….

Before anything starts, a dialog shows the order: one column per step (Starts first, Then, After that), where each card says
that it starts now, is already in work or which issues it waits for and why. Its main button names how many
agents start. An asking-pink line names open issues outside the batch that picked ones depend on; the batch does not wait
for them, and Add #N picks them too. A batch that can't run says why.

For a tool over its usage threshold, the preview and the running batch show “Waiting for limit reset at <time>”
on otherwise free issues. Each card names the window, percent used and threshold. An unknown reset time says so.
The preview still offers Start batch. Waiting issues start automatically as the limits clear.
With Auto on, the preview says that each start picks its agent, and which one it would be now.

Defer… lists the stopped job and every job waiting on it. Stop batch… lists all remaining jobs. Both ask before
changing the batch, keep issues open and leave running agents alone. Deferred work stays visible in batch history.

A running batch is the first section of the repo screen: how many have merged, its age, Stop batch (asks first) and the same
columns. A card that has not started has a dashed border.

| Card | Color | Action |
|---|---|---|
| ✓ merged | passing | its PR |
| ● agent works, PR waits for checks or an automatic CI fix, being started | running | Open agent, or its PR |
| Agent asks, mockups, agent stopped without a PR, PR ready or blocked, closed without a merge | asking | Open agent, its PR, or Start… |
| ✗ did not start | failing | Start… |
| waits for #N, a free place, GitHub or a usage reset | muted, dashed | none |

A stopped or finished batch is one line that opens to show its columns, until the next batch replaces it. Below 720px the
columns stack.

## Repo screen

Under the header is what each CLI has left (see Starting agents). It starts with where the repo stands, side by side and below 720px stacked: Just finished, the last 3 tasks with their age, and Next up, one
issue to do next with why it was picked and a Start button (see Next up).

Then comes the work, by kind: a running batch, Changes on main, Pull requests, In work (without a pull request) and Not
started, with the search over all open issues in its head. Below it is the state of the repository: CI, Files in flight,
Branch updates and Activity.

## Next up

A finished task is an issue closed as completed, or a merged pull request that belongs to no such issue. Its age is since it was closed or merged.

The suggested issue is open, not in work and not in a running batch, has no agent or pull request, waits for nothing, is not assigned only to
someone else and is not labeled wontfix, duplicate, invalid or question. It waits for the same links, sub-issues and lines as in a batch.
Of several, one that names no file another branch changes goes first, then the one that most open issues wait for, then a bug, then the
lowest number. Its reason says so: "Nothing blocks it · 2 issues wait for it". Without one, a muted line says what holds the
others up: "Nothing ready: #2 is in work, #16 waits for #2". Nothing starts by itself.

A repo's card on Home has the suggested issue as a row with Start, and what was finished last below it. A planet's panel has both, each on
one line that is cut to fit and has the reason in its title. Before the first GitHub read it shows "—".

## Branches

Files in flight on the repo
screen lists conflicts first, those that need nobody as "Same lines" in the normal color with what happens next, then shared paths with the branches that change them. Expand a branch to see its files.
Shared paths alone do not trigger the red crack in Solar system.

Branch updates, below it and hidden when empty, lists the branch being updated (the running color), own pull requests
that are behind the default branch with the reason they were not updated, and, with "Pull" in the changes color, branches
updated on GitHub that the machine they are worked on has to pull. Activity, the last section and hidden when empty, shows
the last 10 updates, updates that did not happen, merges, stopped runs and agents stopped because their pull request closed or they were complete, newest first, with their commit and age.

Every open pull request has a small Merge button on its row. It is live only when the pull request is ready, and asks first.
A pull request that does not contain the newest default branch is updated instead of merged, and the note says who merges it once
its checks pass. When it could not be updated, a second question gives the reason and offers "Merge untested".
Otherwise it stays, disabled, and its title and the row say why: draft, conflicts, checks failing, behind the base branch, checks running. The Home screen's
Solar panel has no list of pull requests and offers Merge only through its main button.

## Merge ready

The Pull requests head of a repo has a "Merge ready · N" button, hidden at zero, for the signed-in account's merge:manual
pull requests that are ready. It asks first and lists them in order, lowest number first. While a run is on, the running color names the pull
request, what it waits for and what comes next, beside a Stop button, which stops before the next merge.

## Inbox

From the approved mockups for [#111](https://github.com/twzoom/dev-mods/issues/111). Its items are the Needs you rows of
Home, each on the row of its issue or pull request when it has one. An item's most pressing kind names the row's status: agents,
mockups, sent reviews and batches in asking pink, a merge:manual PR ready to merge in the passing color, and failing CI, conflicts, a
stopped Merge ready run and a failed update in the failing color. A kind without a label shows its name, muted.

| Inbox kind | When shown | Clears when | Owner needed |
|---|---|---|---|
| agent-waiting | Real permission or question wait, one item per prompt | Answered or work ends | Yes |
| agent-blocked | A Claude agent that ended its turn with a request (Waiting for you, see Agents), one item per turn. A PR ready to merge goes first | Dismiss, a new turn, Stop, its PR closes, or a newer agent takes the issue over, such as an automatic fix | Yes |
| agent-resume | Confirmed idle agent with open unfinished work and available terminal | New turn, review, PR open or completion | Yes |
| agent-stalled | A stalled agent (see Agents), one item per stall. It never names the work | New turn, or the session ends for good | Yes |
| mockups | Current mockup comment awaiting owner reply | Owner replies, next turn or phase clears | Yes |
| review-sent | A review sent from here that the PR's agent was not told of | Resume, Dismiss review, or the PR closes | Yes, once the agent's turn is over |
| pr-ready | Manual merge PR ready to merge | No longer ready or PR closes | Yes |
| ci-failing | Latest relevant main run failed, or an issue PR's head failed | Passing or newer run, or a new head | Yes, unless an automatic fix is under way |
| update-failed | Latest attempted tool update failed | Successful update | Yes |
| merge-stopped | A Merge ready run stopped early | Its PR closes or gets a new commit, or a new run starts | Yes |
| batch | A batch issue needs the owner, unless another kind asks already and no other issue waits for it; or the batch file can't be read | The issue moves on, or the batch stops | Yes |
| batch-limit | One notice per batch names the waiting issues, tool, window, usage, threshold and reset time | The wait ends or the batch stops | No |
| agent-cache | A waiting agent's prompt cache is about to expire or has expired | The agent takes a turn or stops, or Dismiss warning, which lasts until its next turn | No, a warning |
| conflict | An open PR conflicts with its base | The conflict is resolved or the PR closes | Yes, unless its agent resolves it or waits for its turn |

When CI fails on the head of an issue's open PR, the dashboard resumes that issue's agent by itself: once per head and,
unless `ci.attempts` says otherwise, twice per PR. Meanwhile the row is under Agents working, says who is on it and sends no
notification. Once the failure is the owner's (the fixes ran out, the fix ended without a new commit, it did not start,
`ci.autoFix` is off, the PR comes from a fork or is labeled `ci:manual`), the row says why and notifies.

A cache item (asking pink, "Cache running out") is a Claude agent that waits while its prompt cache runs out: "Claude's
cache expires at <time>" from `cache.warnMinutes` (default 10) before the end of `cache.claudeMinutes` (default 60), then
"Claude's cache has expired" with the context size from the transcript's last usage entry. Its main button is Continue
or Open terminal, unless something else on the row is more pressing, and Stop is in the ⋯ menu. It sends no notification and no
message to the agent. Codex agents are left out unless `cache.codexMinutes` is set. The Solar panel takes this item only
when the repo has no other.

Two open branches that change the same lines are no Inbox item: one merges first, and the other takes it in. When a PR conflicts with its
base, the dashboard resumes its agent to do that: once per head and, unless `conflicts.attempts` says otherwise, five times per PR.
Meanwhile the row is under Agents working, says who is on it or what goes first, and shows the PR as waiting and not as blocked.
Once the conflict is the owner's (the fixes ran out, the fix ended without a new commit, it did not start, `conflicts.autoFix` is
off, the PR comes from a fork, belongs to no single open issue or is labeled `ci:manual`), the row says why, in the failing color. It then names
the affected files, and Fix conflict asks before resuming the issue's agent, naming the tool and the token cost.

## Update

From the approved mockups for [#103](https://github.com/twzoom/dev-mods/issues/103). The header has totals, the next
daily run and a primary Update all button; while running it names the step or the CLI being updated. The address stays `/tools`.

Update all pulls dev-mods, updates the CLIs, runs the same plugin update as `just update`, builds the page and restarts the dashboard on
the same address. Open pages reload once the new one answers, unless a text box, a dialog or files for an agent would be lost: then they do so
later. The lost connection meanwhile is no error for two minutes. While Merge ready or an agent's start is under way the note says
what the restart waits for. The screen is a list of sections, first Dashboard, with one row for dev-mods: its commit and the last result, or the
step in the running color. Then come the Agent CLIs: one row per CLI with its name in its tool color, version and install method, the last
result (✓ in the passing color, ✗ in the failing color, a skip or wait muted, Updating… in the running color),
whether its plugins match main, and an Update button, disabled while running and for a CLI that is off or not
installed. A failed update is an Inbox item with Open Update.

Dictation is the third section: whisper-cli and the model file, each ✓ Found, muted when it is not set up, or ✗ when the settings name
a file that is not there. Below stand the steps for what is missing, for the system the dashboard runs on.

Phone access is the fourth section. Its first row says whether it is on: "✓ On at https://…" in the passing color, "Starting…" in the running
color, ✗ and one line in the failing color, with an Allow HTTPS link when Tailscale asks for it, or a muted "Off" with how to turn it on and what an HTTPS
certificate makes public. Below it is one row per phone: its name, "Connected now" or its last use, and Remove, which asks first.

Pair a phone, on the desktop only, opens a QR code (dark on white, with a border of 4 modules), the link, the code in large letters
and the time left. When the phone is paired it says "✓ iPhone is paired". A code that expired or no longer counts asks for a new one.

An unpaired browser sees one page: "Pair this phone", where to get a code, the code (filled in from the link), a name and one button.
It uses the colors above and the system's own font, as it loads nothing else.

## Usage

Batch starts compare percent used against 80% for five hours and 90% for a week by default. Each percentage can
be set per machine. A window at its threshold still allows starts. A reset counts as zero used.

From the approved mockups for [#104](https://github.com/twzoom/dev-mods/issues/104). The header counts the tools and
names the limit that runs out first. One section per tool, its name in its tool color, holds one card per limit side
by side, stacked when narrow: the label, the percent left, a bar in the tool color and, muted, a countdown to the
reset with its day and time (hours and minutes, days and hours for a weekly limit). A limit whose reset time has
passed shows 100% left; a 5-hour card then has no reset line. A tool without numbers says why, and a failed read adds
its error in the failing color under the last cards. Below, "Tokens per issue, last 7 days" has one table per repo,
with input and output per tool, and "GitHub calls left" has one row per host.

## Setup pane

From the approved mockups for [#102](https://github.com/twzoom/dev-mods/issues/102). A repo's screen has a Setup
button, with the number of differences when there are any; it and `?pane=setup` open a pane to the right of the
sections, above them below 720px. The pane names the branch and short commit, then "✓ matches py-flow" in the passing
color or the number that differ in the failing color, and the sections Hosting, CI, Tests, Workflow and Tooling.
A differing row adds "✗ differs from py-flow:" and why, in the failing color. Before the first read it says it is
reading; after a failed read it shows the error, keeping the last setup when there is one.

## Changes and clean up

From the approved mockups for [#107](https://github.com/twzoom/dev-mods/issues/107). A repo's screen starts with
"Changes on main" when the main checkout has something to commit or push: the file count in the changes color, the
commits to push, and Commit… and Push. Off main it only says which branch the repo is on. Commit… opens a wide dialog
with one row per file (checkbox, path, state, Diff), a message box without a default, and Commit, disabled until a file
is ticked and a message typed. Untracked files and files that may hold a secret start unticked; a secret one is marked
in the failing color and asks a second time. Push asks first. The header's Clean up… button opens a dialog with what
"Will be removed" and what is "Kept" with its reason; Remove N confirms, and the same dialog then shows one line per
item. A refused push shows in the header, a refused commit in its dialog, which keeps the message.

## Shortcuts

Single-key shortcuts show beside their actions. They are ignored while typing.

| Key | Action |
| --- | --- |
| Ctrl K (Cmd K on macOS) | Open or close the command palette |
| Esc | Close the palette, else the Setup pane |
| h, u, t | Home, Usage, Update |
| l, s | List view, Solar system view (on Home) |

## Solar system

From the approved mockups for [#110](https://github.com/twzoom/dev-mods/issues/110). Home's Solar system view shows
the List view's data. Page #05060d behind a 16:10 scene of #070915 with a 2px #1c2036 border, square
stars (#3a4266, #6c76a8, #c9d2ff) and three dashed elliptical orbits in #1f2540.

Each repository is a planet, or the one sun at the center. Without a sun the center holds a plain sun that is no
button. Planets are placed in folder order over the orbits and shrink once there are more than nine. They are 64 by 64
canvases scaled with hard pixel edges, shaded with a 4 by 4 ordered dither: the eight real planets, ringed violet,
ember, gas giant, ocean, jungle, ice, pluto, desert, lava, toxic, crystal, storm and tundra.

Labels use Pixelify Sans (bundled): the folder and CI as PASS, RUN or FAIL. A magenta "!" above a planet means it needs
you, a red crack means a conflict that needs you. Agents circle their planet as moons, spacecraft or an Ingenuity-style helicopter
(a switch above the scene, kept in that browser), magenta while asking; four are drawn, then "+N". Reduced motion
stops them.

A click opens a panel beside the scene, below it in a narrow window: the large planet, its status, a Planet picker and
one main button, the repo's newest Inbox action or Open repo. Agents and mockups are answered on their row, which it opens. Under the scene, each tool's limits are bars of 20 cells
in the tool's color with what is left and the reset time.

| Use | Color |
| --- | --- |
| CI passing | #8fd3ff |
| CI running | #ffd36e |
| CI failing | #ff7a6a |
| Needs you | #ff8ad8 |
| Conflict crack | #ff5a3c |
