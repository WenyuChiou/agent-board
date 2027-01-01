# progress.md format, version 1

`progress.md` is the shared storage read by the interactive board and optional Claude Code pane. Agents report through the installed board's `--report --agent <name>` command, using the board path printed by setup and JSON on stdin. Agents may hand-edit their own block only when that command is missing; hand-kept tasks remain available to people. See [common setup](SETUP.md) for Codex, Antigravity CLI and other host adapters; this specification does not imply live receiving support.

This page says what the pane's parser accepts and what the pane's writer produces. It is written from the code (`hooks/parse.ts`, `hooks/blocks.ts`, `hooks/mirror.ts`, `hooks/ask.ts`, `hooks/journal.ts`, `hooks/view.ts`, `hooks/register.tsx`, and the words the writer uses in `hooks/i18n.ts`). Where this page and the code disagree, the code wins and this page has a bug.

For an agent reading the board, `agent-board --json` prints a redacted document; the only file it may change is the message store, as every read on this computer does when an answer a turn did not take is refused ([Board JSON](BOARD-JSON.md)). Its fields are specified in [Board JSON](BOARD-JSON.md).

In this page "must" and "should" are meant as in RFC 2119, and "the pane" means the Agent Board plugin.

Contents: [File](#file) · [Structure](#structure) · [Steps](#steps-and-marks) · [Tasks](#tasks) · [Agent blocks](#agent-blocks) · [Lifecycle](#lifecycle) · [Language](#language) · [Waiting steps](#waiting-steps-and-ask-kinds) · [Example](#worked-example) · [Checklist](#writing-a-block-from-another-agent) · [Versioning](#versioning)

## File

| | |
|---|---|
| Default path | Fresh independent setup: `~/.agent-board/progress.md`; existing installs retain their selected file. Optional Claude plugin: `~/.claude/progress.md` (`%USERPROFILE%\.claude\progress.md` on Windows). |
| Override | The common installer accepts `--progress-file` and records the selected path in its manifest/bundle. For the optional Claude plugin, checked in this order, skipping empty values: the environment variable `CLAUDE_PROGRESS_FILE`, a full path; then `CLAUDE_CONFIG_DIR`, a folder, in which the file is `progress.md` (there is no `.claude` level inside it). If neither is set, the default path is used. `HOME` and `USERPROFILE` only change where the default path starts; no other variable moves the file. |
| Encoding | UTF-8. Do not write a byte order mark. |
| Line endings | LF or CRLF. Both are read. |
| Missing file | Read as empty. The first writer creates it. |
| Companions | Files the pane writes in the same folder, named after the file with its `.md` taken off: the archive and journal files (see [Lifecycle](#lifecycle)), and `progress-answered.json`, the questions the person marked answered on this computer (JSON `{"answered": [...]}`, one entry per `[?]` step: its block's `session`, the step's place among the block's steps counting from 1, and the step's text, separated by single spaces). `progress-seen.json` records local first observations (JSON `{"seen": {...}}`, keys to milliseconds since 1970): a task's project, title and steps use a SHA-256 key when it carries no time of its own; an agent, session and exact future writer timestamp use a `future:`-prefixed SHA-256 key. These observations let quiet tasks age without changing a block. They are not part of the format, and marking a question answered or a task stepping aside never changes a block. `progress-settings.json` holds the one setting a person can change, `{"historyDays": 7}`: how many days a finished step stays in an open hand-kept task (see [Earlier steps](#steps-and-marks)). The pane and the board script read it only when they sweep; a missing or unreadable file, or a value that is not a whole number from 1 to 3650, means 7. `progress-window.json` is where the board's own window was last put on Windows (JSON `{"x":…,"y":…,"width":…,"height":…}`, screen pixels); only the board script writes it, and a missing or unreadable file means the window opens docked. |

The pane checks the file's modification time and size every 2 seconds and parses it again when either changed.

**Line endings when writing.** Keep the style the file already has. When the pane rewrites the file it uses CRLF for every line if the file contains any CRLF, and LF otherwise, and it ends the file with a line break.

**Concurrent writers.** Native reporters and the board script take a lock file named after the file, `<file>.agent-board-lock` (for `progress.md`, `progress.md.agent-board-lock`), around each write. The pane and `scripts/remote-reporter/merge.py` do not take it; they read back and retry. The pane can take no lock on this file or on `progress-questions.json`, so a change that another program makes between the pane's last read and its write can still be lost. Other writers should hold the lock for the whole read, change only your lines, write, read back:

- Take it by creating the lock file exclusively (Node `wx`, Python `O_CREAT | O_EXCL`). `EEXIST`, and on Windows an access-denied error (`EPERM` in Node, `PermissionError` in Python), means it is busy: try again every 10 ms. If it is still busy after 2 s, stop and report busy. Never write without the lock.
- Right after creating it, write `{"version":1,"pid":<your pid>,"token":"<32 random lowercase hex>"}` and nothing else. If that write fails, close and remove the file you created, then stop: an empty or malformed lock blocks every writer that takes the lock until it is 30 s old (native reporters queue their events, then fail). Then check that the path still holds the file you created (same device and inode as your open file): a process stopped for 30 s before its record was in may have lost it. If it does not, close your file, leave the path alone and treat the lock as busy.
- Release it by closing it, then removing it only if it still holds exactly the text you wrote.
- Never remove a lock you did not create, and never remove `<file>.agent-board-lock.recover` or `.<file>.agent-board-lock.recover.doctor-lock`. Native reporters remove a lock that is 30 s old and whose process is gone, under that recovery file, so a lock left by a crashed writer clears on the next native write once it is 30 s old. That includes a lock whose text is not such a record (empty, cut short, or the NUL bytes a machine reset can leave) and names no process; one that names a process still running is kept. One lock goes sooner: a hook that had to stop the board script it started leaves an empty file `<file>.agent-board-lock.<token>.stopped` beside the lock of that script, with the `token` of that lock's record in its name. A native write that finds a lock with such a file does not wait for the 30 s: it removes the lock, under the same recovery file, and then the empty file. Anything of that name that is not an empty file means nothing and is left as it is. The hook knows the lock by a random word that it gave the script for that run and that the script writes into its record as `run`; a record without that word keeps the 30 s. Leave the empty files to the native writers too. One that a crash left behind stands for no later lock, since each lock has a new token. A recovery file left by a crash is removed too: native reporters do it once it is 30 s old, and only if it holds a whole record whose process is gone; `agent-board doctor --fix` does it at once if the file names a process that is gone, whole record or not, and once it is 30 s old if it names none. Whoever removes it holds that second file meanwhile. A second file left by a crash is taken back once it is 30 s old: by native reporters only if it holds a whole record whose process is gone, by `doctor --fix` also if it holds no whole record and names no running process. An empty one can belong to a process that was stopped before its record was in; that process then finds, by the check above, that it lost it. So neither file is taken from a process that runs and has checked its own. This does not cover a process stopped between its last look at an old file and the removal of it, a program of 0.26.0 or earlier, or process ids from another container or machine.

While you hold the lock, write the new content to a temporary file with a unique name in the same folder, created exclusively, and rename it over the file (Node `renameSync`, Python `os.replace`, not `os.rename`), so no reader sees a half-written file. On Windows the rename is refused (`EPERM`, `EACCES` or `EBUSY` in Node, `PermissionError` in Python) while another process has the file open: wait 10 ms and try again, doubling the pause each time, up to 2 s in all. If it is still refused, remove your temporary file. Then read the file back; if your block does not read as you wrote it, read again and redo your change, up to three tries in all. The pane also reads back and tries again, up to three times. When it reads zero bytes from a file it saw with content a moment ago, it assumes a write is in progress and reads again. It has no such guard against a partial file.

## Structure

A file is made of lines. Only the line shapes below mean anything. Every other line (free text, tables, `#` and `####` headings, numbered lists) is ignored, so a person can keep notes in the file without breaking it.

| Line | Shape | Meaning |
|---|---|---|
| Title | `# text` | Ignored. Optional. The pane writes one when it creates the file (`# 專案進度` in zh-TW; see [Language](#language)). |
| Project | `## name` | Starts a project. `##` must be followed by whitespace. Trailing `#` characters are dropped. |
| Task | `### title` | Starts a task in the current project. Same rules. |
| Note | `> text` | A note on the current task. May be indented. The text is trimmed. |
| Step | `- [mark] text` | A step of the current task. See [Steps and marks](#steps-and-marks). |
| Block start | `<!-- auto … -->` | Starts an [agent block](#agent-blocks). |
| Block end | `<!-- /auto … -->` | Ends it. |

A step that comes before any `###` goes into a task with no title. A step or task before any `##` goes into a project with no name. The pane shows these as `（未命名）` and `（未分類）` (zh-TW; the words follow the pane's language, see [Language](#language)). Avoid both. A `>` note with no task before it is dropped: one right after a `##` heading, or after a block's end marker.

**Ignored regions.**

- Fenced code. A line that starts (after optional spaces) with three backticks or three tildes toggles the fence, whichever character opens or closes it. Everything between, and the fence lines themselves, are skipped. An unclosed fence hides the rest of the file.
- HTML comments. `<!-- … -->` is removed from a line, and a comment that opens without closing hides lines until `-->`, except for the cut-marker rule below. Block markers and the optional question revision annotation below are read first as whole lines.

A tool that rewrites the file skips the same regions: a marker or heading inside a fence or a comment (a block pasted as an example) is never replaced, moved or archived.

A line beginning with `<!--`, with no `-->`, is checked for a cut marker after removing trailing spaces, tabs and carriage returns, then removing `<!--` and any number of spaces or tabs, or none, immediately after it. The remaining text must be nonempty and either a strict prefix of `auto session=`, `/auto session=` or `question=`, or begin with one of those complete starts or `options=`. Thus `<!-- aut`, `<!-- auto`, `<!-- auto se`, `<!-- options=` and `<!-- /auto session=ab` count; `<!-- opt` and `<!-- auto archive of old work` do not. A bare `<!--` remains an ordinary comment opening. U+0085 after `<!--`, and U+FEFF or U+001F after `auto`, remain ordinary comment text. Outside a fence or an already open comment, a cut marker is read as a plain text line and does not open a comment when no later `-->` exists, or a whole-line block start, block end or `##` project heading appears before or on the first later line containing `-->`. This look-ahead also counts whole-line block starts, block ends, `##` project headings and `-->` inside a code fence. Following tasks and blocks then remain visible, and every board surface warns with an estimated count of potentially hidden tasks (at least one). Otherwise it remains an ordinary comment; when that cut marker hides a task heading before the comment closes, diagnostics still show the cut-marker warning without exposing or rewriting the hidden tasks. Reporter detection uses the same UTF-8 decoding as the board and maps the cut line back to its original byte boundary, preserving even malformed bytes before it. Removing only a start marker's ` -->` therefore exposes its task if its end marker supplies that boundary. A complete start marker without an end marker is valid and causes no cut-marker warning or saved fragment; one that a `##` heading, a block start or a block end follows gets the one-line notice in [Rules](#rules), rule 4. Native reporters repair only a cut marker followed by whitespace alone: inside the report lock, after validating the report, they save the exact cut-off end in `progress.md.torn-<date>-<unique id>`, remove the cut line and the blank lines after it, and write the full `<!-- /auto session=ID -->` only when the cut text is the start of the open block's own end marker. They replace the board once with that text and the new report, preserving earlier bytes. When text follows the cut, reporters skip the repair, save no fragment, and keep the existing bytes while adding the new report; the board continues to warn and shows later tasks and reports. A refused repair or failed save leaves the board intact and returns a one-line error and a nonzero status. A fragment created by a failed write, sync, read-back or board replacement is removed if possible.

**Names.** A project name is its heading text. The pane puts the current session's project first. A heading belongs to a session's project when the heading's first word (up to the first space, `(`, `（`, `·` or `—`, compared without case) equals the repository name, the repository folder name, or the session folder name. `## persona_framework (PFC)` belongs to a session in the repository `persona_framework`. Name your project heading after the repository. A task from the pane's quick add, a new block that Claude Code writes and a new block pasted from elsewhere go under the heading that is the whole name, compared without case, wherever it stands; else under the first one that says more behind the name (`## demo (shop)` or `## demo notes` for `demo`), or that is the name without its note (`## demo` for `demo (shop)`). Any other name gets a heading of its own at the end of the file: `demo site` joins neither `## demo` nor `## demo shop`. A heading reads without a `#` at its end (`## C#` is the project `C`, `## C# ##` is `C#`), so when no heading reads as the whole name `C#`, a new task for it goes under `## C#` first, then under `## C# notes`, then under `## C`.

## Steps and marks

```
- [x] Reproduce the bug
  - [~] Add a failing test — runs only on CI
- [?] Pick a version — 0.6 or 1.0?
```

A step line is: optional indentation, a bullet (`-`, `*` or `+`), whitespace, `[`, one mark character, `]`, whitespace, then the text. Text is trimmed. A line that does not have all of these is not a step. In particular `- [x]` with nothing after the bracket is not a step, and a numbered item (`1. [ ] …`) is not a step.

| Mark | Meaning | Status name in the code |
|---|---|---|
| `[x]` | Done. `[X]` is read the same. | done |
| `[~]` | Doing: the step being worked on now. | doing |
| `[ ]` | Not started. | todo |
| `[?]` | Waiting on the person: they must answer, decide, do something, or tick it. | waiting |
| `[>]` | Running: waiting on something that moves on its own (CI, a long job, someone else). | running |
| `[!]` | Blocked: stuck. The step's note says why. | blocked |
| `[-]` | Cancelled. Counts as neither done nor open. | cancelled |

A row shows an open `[!]` as `stuck: …` while its session is waiting or working, also when the same task has an open `[?]`. A stopped (`ended`) session shows its ended phrase even with an open `[!]`, and its `[!]` is not counted as stuck on any surface, because its blocker is history: no agent is left to unblock it. The steps stay readable when the row is opened.

A completed handoff uses the existing cancelled mark, for example `- [-] Finish export — Handed to Export session`. Keep the recipient in the note; the source has no remaining responsibility for that step. A nonempty task with only cancelled steps is closed with zero completed steps, even while an activity hook reports the session waiting. Empty tasks remain open. This is an owner declaration, not proof that the recipient received a message or accepted a tool action. Ordinary proposals and transport receipts must not cancel work.

Completing an uncached agent block also retains its exact parsed cancelled text through later prompt updates, without inferring a recipient. The internal completion snapshot keeps up to 256 cancelled lines of at most 4,096 characters each outside completed-work counts; larger snapshots are refused rather than clipped. A fresh producer mirror can supersede that snapshot. FORMAT v1 is unchanged.

Any other character between the brackets makes the line a non-step.

An agent may put `<!-- question=<64 lowercase hex characters>:<positive decimal revision> -->` on its own line after a step inside its auto block. This optional annotation supplies a producer identity and revision for the preceding step; it is metadata and never visible step text. The Claude writer hashes the stable task id, scopes it to the owning session/project, and increments that task's revision on an explicit ask, including the same words asked again. A question it sums up from a turn, in a session without a Task list, gets the annotation too, with the next revision of the session's questions, so two summed-up askings of the same words differ even when a step id is reused; an answered summed-up step keeps its line. A reader closes an older asking of the same words in the same session once its annotation is gone from the source and another asking of those words is there that still waits and has a higher revision. An annotation with the same identity but another revision or other words closes that identity's older asking in any case. List reloads, heartbeats, whitespace and unrelated task changes preserve it. Keep the annotation with its step when reordering. Identical duplicate annotations are ambiguous and cannot hide multiple independent questions. Existing steps without annotations remain valid and use conservative observation matching. An annotation inside a fenced example, another comment or outside an auto block has no effect. It conveys no answer, approval or delivery acknowledgement.

An agent may put `<!-- native=<claude|codex> options=<JSON array of strings> -->` on its own line after a `[?]` step (after its `question=` line when it has one); `options=` is optional. It says the question is answered in that agent's own window: the board lists the options (at most 8, each clipped to 120 characters) as plain text, says where to answer, and offers no send, reply or copy box for it. Writers escape `-` as `\u002d` and `>` as `\u003e` inside the JSON so the comment never holds `--` or `>`. A line whose agent is not `claude` or `codex`, or whose options are not a JSON array of strings, is ignored, and it never becomes a step, a note or a health warning. An annotation not directly after a `[?]` step inside an auto block has no effect. Older boards ignore the line.

An agent may put `<!-- options=<JSON array of strings> -->` on its own line after a `[?]` step (after its `question=` line when it has one) inside an auto block when no `native=` annotation is present; it is omitted when `native=` is set. It carries the choices the agent itself listed for that question (2 to 9 non-empty strings of at most 120 characters after collapsing whitespace, with no `<!--` or `-->`; a character is one Unicode code point, so an emoji counts as one) so the board can offer clickable choice buttons alongside the reply box, each sending its choice word for word. Writers escape `-` as `\u002d` and `>` as `\u003e` inside the JSON so the comment never holds `--` or `>`. A line with an invalid entry, whose value is not a JSON array of strings, or that has fewer than 2 or more than 9 choices offers no choice buttons and never becomes a step or a note: no choice is cut, shortened or dropped to make a list fit, and the board does not read choices from the question's words in its place. A writer whose agent listed choices the board refuses puts `<!-- options=[] -->`; a refused list, written that way or invalid as it stands, leaves the step with the reply box only, whatever the step's `ask`: no choice buttons and no yes/no buttons, read from the question's words or set by `ask`. Older boards ignore the comment line. The choices come only from the agent's own list: the Claude writer adds the line for a step whose Task metadata has `options`, and, for a valid list, only when the step's `ask` is `choose` or not set, so a valid list beside another `ask` is offered as buttons on no board; such a step has no `options=` line, and another board, which does not see `ask`, works its kind out from the words (see "How a writer sets the kind"). A list inside a reply's text adds no line: the step keeps the plain question and the reply box.

**Counting.** A task's progress is the number of `[x]` steps over the number of steps that are not `[-]`, nested steps included. A task is complete when it has at least one counted step and all of them are `[x]`. The current step is the first `[~]`, or if there is none, the first step that is neither `[x]` nor `[-]`. A task row's one-line status takes the first blocked step, else the first waiting, else the first running, else the current step.

**Nesting.** Indentation sets how deep a step is drawn: one level per 2 columns (a tab counts as 4), at most 3 levels. It is only for drawing. A parent is not done because its children are, and every step, nested or not, is counted on its own.

**Note on a step.** The first ` — ` in the step text (space, em dash U+2014, space) splits the text from a note. `Recommendation letter — waiting for Prof. Lee` is the step "Recommendation letter" with the note "waiting for Prof. Lee". A hyphen or an en dash does not split. The note says what a `[?]` step needs, what a `[>]` step waits on, or why a `[!]` step is stuck. The note on a `[?]` step also decides its [ask kind](#waiting-steps-and-ask-kinds).

**Done date.** The first time the board sees a `[x]` or `[-]` step with no date in a hand-kept task that is still open, it adds ` <!-- done YYYY-MM-DD -->` (the local day) at the end of the line; so does the board's own tick of a step, with that day. The comment is hidden: readers skip it, so the step's text and the task's fingerprint do not change, and a press made on the line as it was drawn before the stamp still finds it. A step already done when the board first sees it gets that day, and nothing is archived on that first pass. A stamp on a line with any other mark has no meaning. A line that already holds another comment is not stamped.

**Earlier steps.** In an open hand-kept task, a `[x]` or `[-]` step whose date is more than `historyDays` (default 7) days before the sweep, counted from the start of that day, moves to the month's archive under its task's title, and the task keeps one plain-text line in its place: `3 earlier steps archived (from 10-28 to 11-01)` (`已封存 3 個較早的步驟（10-28 至 11-01）` in zh-TW, `已归档 3 个较早的步骤（10-28 至 11-01）` in zh-CN). A later sweep adds to that line's count and widens its dates; it never adds a second line. While that line holds a comment of yours, nothing is added to it, and the task's finished steps stay on the board. Readers skip it like any plain line, so it is no step, no note and no owner line; the sweep finds it in every language. Steps marked `[ ]`, `[~]`, `[?]`, `[>]` or `[!]`, `>` lines and agent blocks never move, and a finished task keeps the three-day rule. Only the sweeps do this (the pane's hourly sweep, the board script's sweep and `--tidy`); a person's tidy and Clean up do not.

## Tasks

A task is a `###` heading with its notes and steps.

**Hand-kept tasks** are tasks outside any agent block: the ones a person writes without markers, and the ones the pane's quick add writes (`+ project: title due 11-20; step; step` in the pane's box, or `/progress add …`; it adds a `###` task at the end of the project's section, with a due note and one `- [ ]` line per step). Agents use the report command for their work. Their `>` notes are the task's background, with any due-date phrase removed, joined by ` · `. If one note starts with a background label (see below) that note alone is the background.

**Who wrote a hand-kept task.** An AI that adds a hand-kept task by editing the file, or a person who copies its session, may end the `###` heading with `<!-- session=<id> agent=<name> -->`, where `<id>` is the `session=` of that AI's agent block in the same file (6 to 64 letters, digits, `_` or `-`, starting with a letter or digit), or the block's `resume=` id, and `<name>` is the block's `agent=` (1 to 32 letters, digits, `_` or `-`, starting with a letter or digit, read in lower case; `claude` for Claude Code). An AI writes both: the page then lists the task under that AI's group and shows its mark on the second line, also after the block is archived. An older trailer, `<!-- session=<id> -->` with no `agent=`, names the AI of the block it matches. One that matches no block on the board (the block was archived, or the id is wrong) reads as Claude Code, which wrote such trailers before `agent=` existed; nothing more is guessed from it. A trailer whose id or name is not of that shape, or that sits on a task inside an agent block, names no writer, and neither does a task with no trailer: the task then shows in Needs you (for a do-now step) and in the full list under no AI. The comment is hidden like any other: the task's title, its fingerprint and every press on its steps are the same with or without it. The board never writes or rewrites a trailer, so a file a 0.25.1 board wrote keeps every trailer byte for byte; a board that does not know the trailer (0.25.1 and earlier) reads the file as before, with the task listed without an AI. Nothing else is read from it: the name places the task in a group and gives that AI no way to deliver to it, and a task never changes its agent block, state or counts.

**Background line.** The background of an agent block is the first note that starts with a background label, followed by one line of text in any language. The label is `背景`, `Context` or `Background` (any letter case), then optionally spaces, then a `:` or `：`. Other `>` notes of a block are not shown by the pane, except the handoff line below; people reading the file see them. The pane's writer uses `背景：` in zh-TW and zh-CN and `Context:` in English (see [Language](#language)); a reader accepts all three.

```
> Context: Duplicate charges happen when a provider retries a webhook.
> 背景：Duplicate charges happen when a provider retries a webhook.
```

**Handoff line.** Optional. A note that starts with `交接` or `Handoff` (any letter case), then a `:` or `：`, is one line for whoever takes the work over: what is done, what is stuck, the next step. The pane shows it on the opened row and passes it on with **Take over and finish**. It is never part of the background. The pane's writer adds it after a compaction, in the pane's language (`交接：` in zh-TW and zh-CN, `Handoff:` in English).

```
> Handoff: Webhook dedupe written; stuck on the flaky retry test; next, rerun it three times.
```

**Due date.** The first match, looking at the task title and then each note in order (never the steps), of:

```
(截止|due) <separators> <date>        date = [YYYY<sep>]M<sep>D, where <sep> is - or /
```

- `截止` or `due`, in any letter case. `due` must start a word: the character before it is not an ASCII letter, digit or underscore, so `overdue 3-4` and `task_due 3-4` are not due dates, and `下週 due 3-4` is. `截止` has no such rule.
- Then any run of whitespace, `:` and `：`, or nothing at all.
- Then the date: one or two digits for the month, a `-` or `/`, one or two digits for the day. A year may come first, as four digits followed by `-` or `/`. `2026-10-31`, `2026/10/31`, `2026-10/31`, `10/31` and `10-31` are read.
- `/` is stored as `-`.
- A month outside 1–12 or a day outside 1–31 makes no date: `due 13-45` is ignored, and so is `due 26-10-31` (read as month 26, day 10). A day the month does not have, such as `due 2-30`, rolls over into the next month.

A date without a year is the nearest such day that is at most 60 days past: on January 2, `due 12-28` is five days late and `due 10-31` is next October. Days are counted from today on the computer that draws the board. An open hand-kept task due within 14 days, or already late, is listed under "due soon" instead of with other work. It is marked urgent when it is due within 3 days or late, and "soon" within 7. A block can carry a date too, but a block in state `waiting` is listed with the questions instead.

Examples: `> due 10-31`, `> due: 2026-11-05`, `> 截止 11/20`. The pane's quick add writes the note as `> 截止 MM-DD` (zh-TW, zh-CN) or `> due MM-DD` (English).

## Agent blocks

An agent block is the part of the file one session owns. The pane's Claude Code writer produces one per session. Other agents update theirs through `--report --agent <name>`; the writer preserves every other session's block. The manual syntax below describes the stored format and the fallback when the command is missing.

```
<!-- auto session=2be48af2 agent=claude state=waiting updated=2026-10-16T14:32:05.123Z -->
### Task title
> One line of status for people reading the file
> Context: Why this work exists and what it should end as
- [x] A finished step
- [?] A step that needs you — what it needs, in one line
<!-- /auto session=2be48af2 -->
```

### Markers

Start marker, on a line of its own, starting in column 0:

```
<!-- auto session=<8 chars> agent=<name> state=<working|waiting|done|ended> updated=<ISO 8601> [replied=<ISO 8601>] [resume=<full session id>] [dir=<percent-encoded folder>] [pr=<n> ci=<none|pending|pass|fail>] [origin=run] [parent=<session id>] [endedby=daemon] [agentpid=<n> agentstarted=<epoch ms> host=<64 hex>] -->
```

End marker, same placement:

```
<!-- /auto session=<8 chars> -->
```

A marker with anything before it on its line (a space included) or anything but spaces after it is not a marker; the line is then read as an ordinary HTML comment. `<!--auto … -->` without a space also works, but write the form above.

An attribute is `name=value`, where the name is letters, digits, `_` or `-`, and the value is any text without whitespace. Names and the fixed values are lower case and are matched with case (`state=Done` reads as `waiting`); only `agent` is lower-cased by the reader. Unknown attributes are ignored, so a writer may add its own.

| Attribute | Writers must give it | Value and effect |
|---|---|---|
| `session` | Yes. The parser needs only this one. | Identifies the block. Any text without whitespace; use 8 characters, `[0-9a-f]`, and use the same id for the end marker and for every rewrite. Hand-written blocks must not share an id. Independent local reports may share a hash prefix only with distinct full native bindings and matching full owner digests; the prefix alone never selects a block for a rewrite. The pane names it when it tells the person where to answer a `[?]` step, and for `agent=claude` offers it to copy (when there is no `resume`) only if it is a plain id: 6 to 64 letters, digits, dashes and underscores, starting with a letter or a digit. |
| `agent` | Yes | Name of the agent in lower case: `claude`, `codex`, `gemini`, `cursor`, `aider`, `continue`, or your own. If missing: `claude`. For every agent but `claude` the pane shows the name beside the block's project and questions, words a working block as `<agent> is working` (zh-TW: `<agent> 正在做`) instead of `Claude is working`, and tells the person to answer a `[?]` step in that agent's session (`Reply in the "<task>" session (<session>, <agent>)`). |
| `state` | Yes | `working`, `waiting`, `done` or `ended`; see [States](#states). If missing or not one of these: `waiting`. |
| `updated` | Yes | When the block was last written, ISO 8601, read with `Date.parse`. Write UTC with a trailing `Z`, for example `2026-10-16T14:32:05Z`. A time with no zone is read as the local time of the machine running the pane; a date alone (`2026-10-16`) as midnight UTC. If missing or unreadable the block's age is unknown: ordinary age rules never show it as stopped or archive it, whatever its end marker and state (a `done` block with no readable time is not listed as recently finished either), so it stays in the file until someone removes it. Always write it. A closed Codex run can still be archived when its exact session history proves its origin. |
| `resume` | No | The agent's full session id: 6 to 64 letters, digits, dashes and underscores, starting with a letter or a digit (so the commands below never read it as a flag). Beside the block's `[?]` steps, the pane, the terminal board and the board's page name the session by the start of its id (for an id in parts, such as Hermes Agent's, the start of its last part) and show the whole id, to find the session in that agent's session list. Where the agent reopens a session by id, they add the command that does it once that session is closed, in its folder (`dir`): `claude --resume <id>`, `codex resume <id>`, `grok -r <id>`, `gemini --resume <id>`, `hermes --resume <id>` or `opencode -s <id>`. A phone on the local network gets the id only. The pane, the terminal board and the page also copy the id. For an ended or stopped session of those agents the pane shows that command. A block without it says there is no way back to its session from the board. With `agent=grok` or `agent=codex`, a UUID here (and `dir`) lets the board's page (`agent-board.mjs`) answer the session once it is `ended`, by running `grok -r <id>` or `codex exec resume <id>`; the board writes it from that agent's own hook report, an agent that writes its own block leaves it out, and a block pasted into the page or merged from a remote fragment loses it. Any other value is ignored. |
| `dir` | No | The session's folder, percent-encoded as `encodeURIComponent` does (spaces become `%20`). Used with `resume` to show `cd '<dir>' && claude --resume <id>` (or that agent's own command), or a PowerShell `Set-Location` for a Windows path, and as the folder the board's page runs Grok Build or Codex in; without it the page does not answer the session. Like `resume`, a pasted or merged block loses it. An undecodable value, or one that decodes to a control character (a line break, a tab), is ignored. |
| `replied` | No | A UTC timestamp for the owning agent's accepted chat reply. When it is at least as recent as `updated`, the board says the person replied and removes the question from Needs you. The original `[?]` step and its question record remain open. The agent removes the marker when its next report settles the question or asks again; Resolve on its pane row can close the record immediately. A lifecycle refresh may carry the marker forward with `updated`. |
| `reported` | No | Two UTC timestamps with milliseconds, joined by `/`: when the agent itself last wrote the block, and when the person marked the task done. Only the board writes it, with that press, since `updated` is then the time of the press. Settings and `doctor` take the first one for the agent's last report. It counts only while the second one equals `updated`, so it ends with the block's next update. Any other value is ignored. |
| `pr` | No | A pull request number, a positive integer. Shown as `PR #n`. Other values are ignored. |
| `ci` | No | `none`, `pending`, `pass` or `fail`. Shown after the PR number, only when `pr` is present. Other values are ignored. |
| `source` | No | `turns` when steps were summed up from session turns; `codex-local`, `cursor-local` or `opencode-local` for the independent local reporter. Readers show the block the same way. |
| `owner` | No | Full SHA-256 of `<agent>:<full-session-id>` for a local reporter. Prevents accidental short-id collisions and pasted replacements of its block; it is not an authentication credential. Older readers ignore it. |
| `origin` | No | `run` is retained on legacy run blocks and weak Codex hints, and written on the block of a strong Codex run that names no parent. A strong Codex run that names its parent and a Claude print-mode session write no new block. A conversation a person started and typed into carries no `origin`. Any other value reads as a person's. A legacy run is never a row of its own; see [Runs an agent started](#runs-an-agent-started). |
| `parent` | No | With `origin=run`, the session that started the run: its full session id (`resume`) or its block id (`session`), the same characters `resume` allows. Without `origin=run`, or with a value that is not an id, it is ignored. A run with no parent, or whose parent is not in the file, counts on the folded "Background runs" line. |
| `endedby` | No | `daemon`: the session's end came from Codex's daemon unloading its thread (#2037), so a background resume may still reach it. Only the local Codex reporter writes it, on an `ended` block; its next event drops it. Any other value is ignored. |
| `agentpid` | No | The agent process id (Claude Code, #1092; OpenCode, #1595; Codex on Linux, #1092; Antigravity CLI on Linux, #1589): a positive integer. Claude Code writes its own process; for OpenCode, the board script writes the OpenCode process that started its hook worker; for Codex, on Linux only, the board script writes the Codex terminal it finds by reading `/proc` up from its hook at `SessionStart` and `UserPromptSubmit`, and writes none when that walk reaches Codex's shared server (`app-server`) or cannot name the terminal for certain. A later such event with no terminal removes the fields. For Antigravity CLI (`agy`) on Linux, it walks `/proc` upward without spawning and stops on shared daemons. The board reads it to tell a closed agent window from a live session, without waiting 12 h. Antigravity Desktop App and other agents write none. A value that is not a positive integer is ignored. It never appears in visible text, `--json`, the page, the LAN page or any transmitted content. |
| `agentstarted` | No | The agent process start time in epoch milliseconds (Claude Code and Codex, #1092; Antigravity CLI on Linux, #1589; an OpenCode block has none, so a reused pid keeps its row): when the process that wrote `agentpid` started. The board compares it with the live process's start time, so a reused pid is not mistaken for the agent still running. A value that is not a positive integer is ignored. It never appears in visible text, `--json`, the page, the LAN page or any transmitted content. |
| `host` | No | A SHA-256 hash (64 hex characters) of the host the agent runs on (Claude Code, #1092; OpenCode, #1595; Codex, #1092; Antigravity CLI, #1589): the platform and hostname, hashed, never the hostname itself. On Windows, Antigravity CLI writes `host` without `agentpid`, while Antigravity Desktop App writes none (and clears prior CLI `agentpid`/`agentstarted`/`host`). The board checks the pid (or Windows `agy` presence lock when `host` is present without `agentpid`) only when this hash matches the reading machine; a block from another machine (a remote reporter, or WSL and Windows sharing one file) or a Desktop App block without `host` keeps the 12 h rule. A value that is not 64 hex characters is ignored. It never appears in visible text, `--json`, the page, the LAN page or any transmitted content. |

An inbox prompt receipt keeps no prompt text. When the host supplies an identity
for the turn, the receipt keeps its hash. A board lookup can restore a question
to Needs you only when its result identifies the same turn and session.

The independent local reporter keeps its hash prefix in `session` and writes its own
validated full native id in `resume`. Live receivers match that full id and agent,
not the hash prefix or a task title. This identifies the report; it does not register
a receiving connection or prove that lifecycle hooks ran. The reporter adds no `dir`
or permission to start another process. Ordinary hand-written agent blocks still
leave these local bindings to the host integration. The local writer checks each same-prefix block: a peer with a different full owner must have a valid native `resume`, an `agent`, and an `owner` equal to SHA-256 of that binding, with the same prefix. It preserves that peer unchanged. Missing or contradictory ownership and multiple copies of the current owner are refused without saving the report. Completion adoption and run withdrawal select the same exact owner; this is collision protection, not authentication.

### Body

Between the markers, in this order:

1. `### title`, one line, exactly one per block. It names the outcome in plain words. Put it directly under the start marker. A block can hold a second `###`, but the pane reads it as a separate hand-kept task, without the block's state. The installed writers leave such a task where it is, with every line below it, when they write or remove the block. They take it along when those lines hold a comment or a code fence, and when another line of the file would then read differently.
2. Optional `> ` lines. By habit the first is a status line for people (the pane's writer puts the state, branch and pull request there, in the pane's language: `等你回覆 · fix/webhook-retry · PR #482 · CI 跑中` in zh-TW; see [Language](#language)). The pane does not read it.
3. Optional `> Context: …` (or `> 背景：…`), the background line.
4. Steps, one line each, in the order they will be done. Nesting is allowed; the pane's own writer writes a flat list.
5. Never a `##` heading. A `##` always starts a new project and ends the block.

Blocks with no steps are not worth writing. The pane's writer removes a session's block when its list becomes empty, and its `##` heading too if that leaves the section with nothing in it. A heading's line that holds more than the project's name, such as a note in a comment, stays; the archive treats an emptied section the same way. The emptied headings stay as well where taking them out would take along a task that a person typed into the block.

### Placement

Put the block under the `## project` heading of its repository, after what is already in that section, with a blank line before the start marker and after the end marker. If the heading is not in the file, add it at the end of the file first. The pane's writer does exactly this.

### Rules

Agents use the report command; these write rules apply to writer implementations and to the manual fallback only when the command is missing.

1. One block per session. Reuse the same `session` id for the whole session.
2. Rewrite only between your own markers. Replace the whole block each time; it is derived state. Only a second `###` in it is not yours: leave that heading and the lines below it as they are.
3. Never edit, move or delete another session's block, or anything outside your own markers. Leave every other line as it is.
4. Keep both markers. A block without an end marker still reads (up to the first blank line, a second `###`, the next block or the next `##`), but it is never archived, and when a writer updates or removes that session's block it replaces or removes only the opening marker line, leaving the lines below it and everything after them as plain text. One that a `##` heading, a block start or a block end follows, or any block with no end marker once `progress.md` has stayed unchanged for 10 seconds, was cut off by a write that never finished: the questions on the board are read without waiting for it, its own questions stay as they were until it has its end marker again (none is counted as answered or gone, and none is recorded anew), its `[?]` steps still wait on the person (each shown by its saved question when one was recorded, otherwise as written and not yet recorded), and the pane, page and board script note it in the folded Board health section or at the bottom, naming the agent and date rather than a line number or session id. A block whose end marker was itself cut is named by the warning about a cut marker instead. While the file is still changing, one followed by nothing but other text (a step after a blank line, a fence, a comment) or at the end of the file may still be being written, and the questions wait for it.
5. Update `updated=` on every write. Update `state=` whenever it changes.

### States

| `state` | Means | What the pane does |
|---|---|---|
| `working` | The agent is running now. | Shows the task as being worked on (`Claude is working`, or `<agent> is working`). `[?]` steps are still listed as questions. |
| `waiting` | The agent stopped and steps remain. It is the person's turn. | Lists the block's `[?]` steps under "Waiting on you". With none, the task stays with the work in progress, showing its next, running or current step. |
| `done` | The agent reports that its work is finished; questions may remain in the report. | Lists the task as recently finished for up to a day after `updated`. Tasks that still report questions then stay under Stopped with Archive available, including resolved or hidden questions. |
| `ended` | The session closed with steps left. | Shows the task as left behind and open to take over, with its open steps. |

A task with all steps done is shown as finished whatever its `state` says, but only `state=done` makes the block leave after 12 hours, unless it still has a `[?]` step.

## Lifecycle

### Stopped sessions

A block in state `working` or `waiting` whose `updated` is more than 12 hours old is treated as `ended`: the pane says the session stopped. Its unresolved `[?]` steps leave Waiting on you and stay with the task under Stopped. The pane's own session stays live, including immediately after a resume. Questions from another ended or done session do the same; a done task keeps them in its recent-completion entry while shown there. Resolve on the pane closes one question. Nothing in the file changes. Writing the block again (new `updated`) brings it back. This covers agents that crash or whose terminal closes before they can write `state=ended`.

A Claude Code, OpenCode, Codex or Linux Antigravity CLI block that carries `agentpid` and `host` (#1092, #1595, #1589), with `agentstarted` where Claude Code, Codex or Antigravity CLI writes it, is treated as `ended` as soon as the board reads it and finds that agent process gone on this machine, without waiting 12 hours: the process id is checked with a signal that never touches the process, and a live pid is compared with its recorded start time, so a reused pid is not mistaken for the agent still running. On Windows, an `agy` CLI block (`antigravity`, with a valid `resume` id, `host` matching this machine, and no `agentpid`) is also treated as `ended` once its presence lock file under `~/.gemini/antigravity-cli/presence/<id>.lock` is unlocked (#1589); Antigravity Desktop App blocks carry no `host` (and live desktop hooks clear prior CLI identity) so resuming in the desktop app ignores any leftover CLI lock file. When multiple Antigravity copies share a `blockKey`, the newest copy decides whether it holds an unresolved `[?]` step so closing questions from an exited `agy -p` run remain open in `Needs you`. A block from another machine (a different host hash), a block with neither pid nor an applicable unlocked Windows CLI presence lock, and any lookup the board cannot complete all keep the 12-hour rule. A session that reports again (a resume, a new process id) is live again and its question is raised again. Nothing in the file changes.

A waiting Codex block with a `[?]` step and no `agentpid` (Windows, macOS, or Codex's shared server) that has had no new event for more than 30 minutes keeps its answer controls under Earlier and adds "The window may be closed." with Archive (#1092). It never says the window closed. `SessionEnd` still ends the block when it arrives.

If the writer's timestamp is more than five minutes ahead, the row marks it as a future time and counts silence from the first local observation of that exact agent, session and update. The pane, `--watch` and the page keep this observation in `progress-seen.json`; repeated polls, restarts and the local clock catching up keep the original baseline. A different writer timestamp starts a new observation. Read-only surfaces use the existing observation; if none has been established they show unknown age rather than inventing one. Automatic archival still uses the original writer timestamp and the rules below. Question identity, source snapshots and question-age baselines keep their own original values.

Every currently present future update keeps its baseline, including boards with more than 500 such rows. Manual observations retain their 500-entry bound separately. Before the source settles, up to 500 absent future updates are kept as a grace record; once it has settled, absent records can leave. An empty read retains the existing clock baselines until tasks return, without adding new ones. Automatic completion entries keep the same future-time marker and known or unknown age as other agent rows.

### Runs an agent started

A row is a conversation a person started and typed into. A strong Codex run that names its parent and a Claude print-mode session write no new block, row, run count or question; a strong Codex run that names no parent writes a block marked `origin=run` with no `parent=`, counted on the "Background runs" line (#2272). Existing blocks and weak Codex hints remain readable: a legacy run carries `origin=run` and, when the writer knows it, `parent=`. The board draws no row for it: the row of the session that started it gets one line, for example `+3 runs by Codex, last 20 min ago`. A run with no known parent is counted only on one folded line, "Background runs", which is not part of the header counts. A parent that is itself a run passes its runs up to the person's session, up to 8 steps.

Two blocks with the same `agent` and the same full `resume` are one session. The newest `updated` is the row (the later one in the file on a tie); the other is listed under Stopped and may be archived while it still looks live. If either carries `origin=run`, the session is a run.

Local reporters use only what their host already gives. Codex suppresses a strong run from the first record of the session's history file (`originator`, `source`, `thread_source`, `parent_thread_id`), else whether the session has a history file at all (a hint that a later event with a file replaces). Claude Code suppresses print mode (`claude -p`) while leaving any existing block alone. Writers that give no such signal write no `origin`, and their sessions stay rows. A writer retaining a weak run hint and not knowing its parent may set `parent` to the person's session that is working in the same project at that moment, but only when exactly one such session is; with two or more it sets none, and the run is counted as a background run. A reader never guesses one. The board script's tidy also archives closed old Codex blocks, with or without `origin=run`, when their exact session history proves a strong run that names its parent; questions do not delay that archive. A closed block whose history proves a run with no parent stays, and its marker gets ` origin=run` with no `parent=`, so it counts on the Background runs line; its other bytes stay. It checks at most 50 session ids per pass, newest block first, with at most 60 directory reads per lookup. An unreadable or missing record supplies no run proof and leaves ordinary age rules in place. The plugin sweep does not perform these lookups.

### Unanswered question visibility

Question identities and source copies live in the additive `progress-questions.json` sidecar. A source copy holds the question's line, the task's title and background, the agent and the session. Copies from a block or hand-kept task also hold the marker fields and step marks. Needs you shows unresolved asks from sessions still considered open through exactly five days after the question was asked. When the question time is unavailable, the board uses durable first observation. Heartbeats, duplicate imports, reconnects, whitespace and unrelated updates never refresh the baseline. Explicit producer renewal or a substantively new ask gets a fresh incarnation. Older asks and asks from ended, closed, gone, possibly closed or unsure sessions appear under Earlier. Reply status remains visible separately. A reply in flight or handed to the agent leaves the Needs you list and count. Recent asks from possibly closed or unsure sessions keep their answer controls in Earlier. A hand-kept ask moves to Earlier with its answer controls when a later step is doing (`[~]`), done (`[x]`) or handed over (`[>]`). Saved hand-kept asks move to Earlier when their question step is gone, except in frozen scopes. Ended sessions and asks older than five days are kept there for review. Manually hidden questions keep their Show again control. Waiting on others has its own folded list. Approvals come first, then questions the board can send, then paste-only questions, newest first within each tier; the questions one session has open on a task stay together and keep their order, at the place of the newest. An approval that can only be answered in the session's own window (no turn to send to, or a cut command) is listed with the other approvals under All, not in Needs you, and is not counted. The initial list shows up to five cards and counts eligible cards in the overflow. Opening a shelf never renews, answers, approves, completes, cancels or sends a question. Stopped and completed task rows keep their source questions for review.

Source copies and immutable retired/consumed proof files are retained without age pruning. A copy written before 0.24.0 holds the whole task and reads as the same copy of its state and marks. Read-only readers do not create baselines. Duplicate manual task titles without producer identities remain ambiguous and visible. Explicit archival requires a durable source copy; failed storage leaves the source intact. Archived unresolved questions remain recoverable with their original age.

### Archive

**Confirm done** on the pane or interactive board changes every open mark (`[ ]`, `[~]`, `[?]`, `[>]`, `[!]`) to `[x]`, preserving `[-]` and existing `[x]`. It is available for hand-kept tasks and ended/stopped agent blocks, with the same more-than-12-hour stopped rule above. A block also receives `state=done` and the current `updated` time. The Claude Code plugin leaves a block that was marked done after the last turn of its conversation as it is when that conversation is opened or closed, if its own list has the same steps, questions and choices; the next turn writes the steps as Claude has them (#2918). Each newly completed step is journaled. Changed selections and live blocks are refused, no message is sent, and the normal archive timing below still applies.

When a cached owner exists, its rendered title, steps, statuses, context and binding must match the selected block before confirmation. Newer cache clocks and ambiguous content changes are refused even if the cached owner is ended/done or its clock equals the selected block's clock.

The optional pane saves completion in immutable records separate from the owner's mutable mirror. Reads apply completion to the exact source snapshot or a provably older ordered snapshot; changed equal-order and newer work are preserved. If no cached owner exists, the record binds the selected block fingerprint, owner and completed steps to the confirmation time. It rejects an old first inbox delivery; a changed owner with a source time at/after confirmation, or with no provable source time, is preserved. These records have no age-only expiry, so a delayed owner cannot outlive its completion fence. The common local reporter adopts an exact owned board completion into its session JSON at the next lifecycle event, under its existing board lock; a fresh explicit task report can introduce new work. These are synthetic-tested contracts, not native model acceptance. Progress files and SDK storage remain separate writes using the existing read/write/readback protocol; this is not an atomic cross-process transaction, and passive polling does not repair an intervening writer's raw file. Writers that bypass these readers and the common local reporter do not receive completion in a private cache.

Old work moves out of `progress.md` into a monthly file in the same folder, so the file stays about what is open.

| What | When it leaves |
|---|---|
| A block with `state=done` | More than 12 hours after `updated` |
| A block in any other state (`working`, `waiting`, `ended`) | More than 3 days after `updated` |
| A finished hand-kept task | Clean up moves it at least 3 days after the recorded first observation of every step done, subject to the upgrade grace below; unattended sweeps only count it in 0.24.1 |

Automatic sweeps move a block containing a visible unresolved `[?]` step only after it has been quiet long enough, and only once they have saved and read back the same complete question snapshot the explicit archive requires; if that fails the block stays. An `ended` or `done` block that asks goes after more than three days (a done block that asks does not get the shorter 12 hours); a `working` or `waiting` block that asks goes after more than seven days with no report (a block with no `state` or an unknown one reads as `waiting`). The question is kept: it stays in the question list and shows under Older unanswered questions, where it can be hidden and shown again, the same as after an explicit archive; answering it from the board and bringing its block back are not offered yet. Only blocks with their end marker move. A block without one stays until someone fixes it. While a task that a person typed into the block is open (see [Body](#body)), only the agent's own task moves: the typed lines stay where they are, all of them, without the markers, and are hand-kept tasks from then on, also for the rest of the same sweep. When every typed task is finished the block moves whole, and also when a writer would take the typed lines along. A block whose `updated` is missing, unreadable or in the future never moves. A pane sweep keeps its own session's block; standalone `--tidy` has no current-session exemption.

A Claude Code session that is still open does not bring an archived block back by writing it again. Each time the board archives a block of a Claude Code session (not a run, and not another agent's block), it saves a note in `progress-archived-sessions.json`, beside `progress.md` and before `progress.md` is replaced (a replace that fails takes the note back out). A note is `{agent, session, resume, hash, at}` in a `{"version": 1, "notes": [...]}` file: the session as the block's marker names it (the agent, the short id and the full `resume` id when the marker has one, matched the way the board matches a session to its block) and a SHA-256 of the lines between the block's two markers. The project heading is not part of it, so the heading the block sits under never matters. When the block the pane would write is the one noted for its own session, every line the same and only `updated` newer, and it is not in `progress.md`, the pane leaves `progress.md` as it is, whichever month the archive sits in. A block with any changed line (a new step, a step no longer done, another state, branch or pull request line) is another block and is written as before. A note has no time limit. It ends when Undo brings the block back, when a newer note for the same session is saved, or when the session writes a changed block; at most 2000 notes are kept (the oldest drop out), only as a size guard. When the note file is missing, torn, unreadable or of another version, no note is read and the block is written, as before; an archive never writes over such a file, so the block of that session may come back. The pane and the board's script both change the file by reading it again just before writing and keeping the notes already in it; there is no lock the pane can take, so a write landing between that last read and the write itself can lose a note, and that block comes back once. A note whose archive entry someone deleted by hand keeps the block off the board until it changes (Undo is the way back). A block archived by an earlier version has no note, so it is written once more.

The normal sweep runs when a Claude Code session with the mod starts, once an hour while it stays open, once when the standalone board runs with `--tidy`, and every hour while the page stays running. The standalone command needs no Claude session and installs no scheduler. A person's Clean up press on the pane or page also moves the finished hand-kept tasks whose three days are up, exactly the ones the count line counts, plus the agent blocks the normal sweep moves. It uses the same monthly archive, writing the archive before the board, and keeps tasks still within their three days, open tasks and tasks with a `[?]` step.

In 0.24.1, unattended sweeps (pane start and hourly, `--tidy`, and the page's hourly sweep) only count finished hand-kept tasks and move none. The details line says "N finished tasks can be archived" once their three days are up. If `--tidy` moves nothing else and counts due tasks, it prints that count. "Archive now" and `/progress tidy` (also `/progress 整理` and `/progress archive`) in the pane, the page's "Archive now", and a row's Archive still move finished work at once.

The pane, `--watch` and the page record manual-task fingerprint observations in `progress-seen.json`. The file also holds one reserved entry: when the first recording reader ran with the three-day rule. A task's three days count from the later of that time and its own first observation, so tasks seen done under 0.24.0 get three days from the upgrade. `--tidy` and `--json` only read the record and never arm it; a computer running only `--tidy` counts nothing without that reserved entry. Unknown or future observations keep a task out of the count. The recorded time is a first observation of that completed fingerprint, not proof of its exact completion time.

When the seen file cannot be read, Clean up archives nothing, writes nothing and says that the record of when tasks were done cannot be read. It checks the file afresh before any write; an absent file is readable and contains no observations. The page's hourly sweep also skips that pass and writes nothing, including to the board, archive and seen file. Standalone `--tidy` leaves the unreadable file untouched and keeps hand-kept tasks, while eligible dated agent blocks can still move.

When the board passes its size limit, the pane and page show a one-sentence warning and one Clean up button. The button also shows whenever the count is above zero, even on a small board without a size warning. The numbers and the count of finished tasks that can be archived appear below it in the details line; a zero count is omitted. The terminal board and explicit text print show that line too, without a Clean up button. Nothing is deleted by the archive sweep.

The archive file is named after `progress.md`: `progress-archive-YYYY-MM.md`, in the same folder. For `CLAUDE_PROGRESS_FILE=/work/board.md` it is `/work/board-archive-YYYY-MM.md`. The month is the local month of the sweep. Once a month's file holds 1 MB, the month goes on in `progress-archive-YYYY-MM-2.md`, then `-3`, and so on; each part is a file of its own as described here. A new archive file starts with the archive title in the pane's language (`# 進度封存` in zh-TW; see [Language](#language)) and a blank line. Each moved task is added as

```
## <project> · <YYYY-MM-DD>
### Task title
> …
- [x] …
```

that is, the block without its markers under a heading with the project and the local date of `updated`, the same clock as the file's month. For a hand-kept task the date is the local day of the completion observation used by that sweep, or today for an immediate interactive tidy with no recorded observation, and the entry runs from its `###` line to its last non-blank line before the next heading or block. Whenever a sweep moves something, it also collapses the blank lines it left. A `##` section that the sweep itself left with nothing in it (only blank lines) is removed with its heading, except in the two cases named under [Body](#body). A `##` section the sweep did not take anything from is left alone, even when it is empty, so a person's bare heading stays. The same rule applies when the pane removes a session's block because its list became empty.

### Journal

`progress-journal-YYYY-MM.md`, in the same folder (for `board.md`, `board-journal-YYYY-MM.md`). The month is the local month. Once a month's file holds 1 MB, new lines go to `progress-journal-YYYY-MM-2.md`, then `-3`, and so on; a reader of the whole month reads every part in order. One line per finished step:

```
# Work log
- 2026-10-16 14:32 · checkout-service · Add retry to payment webhook · Wire the key into the handler
```

The line is `- YYYY-MM-DD HH:MM · project · task · step`, local time, 24-hour clock. The separator is space, middle dot (U+00B7), space. In a field the pane replaces any run of whitespace with one space and any ` · ` with `・`, and writes the pane language's word for an unnamed item for an empty field (`(unnamed)`, `（未命名）`). A new file starts with the journal title in the pane's language (`# Work log` in English, `# 工作日誌` in zh-TW; see [Language](#language)) and a line break. A line is read when it matches `^- (\d{4}-\d{2}-\d{2}) \d{2}:\d{2} · (.+?) · (.+?) · (.+)$`.

The pane writes a line when a Claude step becomes completed and when a person ticks a hand-kept step in the pane. It does not watch other agents' blocks. An agent may append lines of the same shape: the pane counts them in "finished today" and in the weekly report (the current and the previous month's files). Appending is optional.

### Last good copy

A computer that stops hard can leave `progress.md` at its full length with zero bytes where its text was. So the board keeps one copy beside it, `progress.md.last-good` (for `board.md`, `board.md.last-good`). The first report that changes the board after the copy is five minutes old makes it again, and a press on the page or on the terminal board makes it again at once. A board with a zero byte, without text or with a cut-off last task is never copied.

The next report or hook event through the board's own script, or the next press on the page or on the terminal board, puts a file of nothing but zeros back to the copy with its own write, and `progress-restored.json` then holds `{"version":1,"at":"<time>","copyAt":"<time of the copy, or null>"}`. The board then stands as it did when the copy was made: a task that came after it is missing until its AI reports again, and a question that was ticked by then and asked again since in the same words reads as ticked. Until it is put back, the page, the terminal board, `--json` and the other commands of that script show the tasks of the copy, and write nothing. The pane in Claude Code does not do this yet: it shows the damaged file as it finds it and adds its block after the zeros.

A file that still has text beside the zeros is not put back, since nothing says what stood where the zeros are: it stays as it is and takes the next report as before, and `doctor` names it. With 512 zero bytes or more in a row in it, the next write first saves the text of the copy as `progress.md.torn-<first 16 hex digits of the SHA-256 of the copy>` (with `-2`, `-3` and so on at the end when another file has that name), for you to take the lost text from; when that fails, `progress.md` is not written. An emptied or deleted `progress.md` is not put back either: a person may have done that.

The page, the terminal board and `--json` (`notices`) say in one line that the file was damaged, how old the copy is that they show, or that there was none: while it is damaged, and for a day after it was put back. For a file that still has text and a copy the line names the copy, as long as 512 zero bytes or more in a row are in it. While a line above the list names something to act on, such as a cut-off last task or a lock that stands too long, the terminal board leaves this one out.

The pane in Claude Code never puts the file back and makes no copy: it writes through Claude Code, which has no lock on the file. While the file holds nothing but zeros, or 512 zero bytes or more in a row, the pane says that it was damaged and that the board opened with `/agent-board` tells you when there is a copy.

### Inbox

The reporter scripts of the optional plugin's connector (and the OpenCode and OpenClaw plugins it writes) save each hook event as one turn file in `progress-inbox/`, beside `progress.md`: `<agent>-<prompt|turn|end>-<time>-<pid>.json`. The inbox holds at most 1000 turn files and 1.5 MB (1572864 bytes), and a turn file is dropped once it is more than 2 days old. A writer that finds it past either limit after its own write removes the oldest turn files first (by modified time, never the file it just wrote) until both hold. It removes and counts only `*.json` turn files: a file a session has taken (`….taking`) and one set aside (`….failed`) stay. A reporter also removes the scratch files of a write (`.tmp`, `.receipt`, `.fallback`, `.timeout`, `.complete`) a minute after they were last written, without counting them. The plugin removes a `….failed` file 7 days after it set the file aside, counted from the time it recorded in its store (`inboxSetAside`, file name to time, written before the file is moved); a `….failed` file with no time recorded (set aside by an earlier release) gets the time of the first sweep that sees it. The file's own date is never used. Moving the clock more than 7 days forward removes every `….failed` file with a recorded set-aside time at the next sweep. A reporter writes a turn to `<turn name>.tmp` and moves it to `<turn name>.json` when it is whole; one that was cut off leaves the `.tmp` copy (a name ending in `.json.tmp` counts too). The plugin removes a `.tmp` file in the inbox once its modified time is more than a day old (a reporter is done in seconds). That removal is not counted in `dropped.log` or in the cleared counts below: a partial write is not a turn the person lost. It never removes a `*.json` turn, a `.receipt`, a `.taking` or a `.failed` file this way. A writer records what it removed in `progress-inbox/dropped.log`, so a dropped turn is never silent. The file is not `*.json`, so no reader takes it for a turn. It has one line for each removal:

```
2026-10-22T04:15:00Z 3 cap
```

that is, `<UTC time> <count> <reason>`: the time as `YYYY-MM-DDTHH:MM:SSZ`, the number of turn files removed in that step, and the reason, `cap` (past a limit) or `age` (over 2 days old). Once the file passes 6144 bytes, in every writer, the writer moves it aside and sums valid lines by UTC day and reason. It keeps days on or after the UTC day eight days back and appends one midnight-UTC line per day and reason, days ascending and `age` before `cap`, then removes its moved copy only after the folded lines were appended successfully. Lines added meanwhile stay in the new file. A leftover `dropped.log.<digits>` copy more than a minute old is claimed by renaming it with the next writer's process id, merged back into the live log and removed by that writer when it removes turns; a copy it cannot add back goes back under its own name, and fresh copies and copies already claimed (with another dot in their suffix) stay. If sh cannot compute the cutoff with GNU or BSD date, it folds every day. A line another writer adds in the instant of the move can be lost, a writer stopped between appending its fold and removing its copy can count that copy twice, and the counts in a claimed copy (`dropped.log.<digits>.<digits>`) a writer was stopped while holding are lost; a half-written `.sum` stays behind as a stray file, its counts still in the moved copy. The OpenCode and OpenClaw plugins name their moved copy with the process id and the time, so a long-running plugin never writes over a copy it kept earlier. A reader sums the counts from a given time on and skips a line it cannot read (`inboxDropped` in `hooks/retention.ts`).

### Cleared counts

The optional plugin keeps its own saved records (an agent's record, `agent:<session>`, and a session's saved task list, `mirror:<session>`) in its store, not in `progress.md`. When a development copy keeps a second store file beside it and one of them is over 1.2 MB, the plugin saves `storeId`, a random id, and measures the one file whose saved top-level `storeId` equals that id. When none or more than one matches, or any candidate cannot be read or parsed as JSON, the 1.5 MB cap and size warning wait; the files are checked again after an hour or when the list of file names changes. A lone file is measured without reading until an identification fails or the remembered file leaves the listing in that session; files all at or under 1.2 MB are measured without reading too. A remembered file leaving forces a fresh check when a file next exceeds 1.2 MB. The store is shared by every board on the computer, so each of these records carries `board`: the first 8 hex characters of the SHA-256 of the path of the `progress.md` it was saved for. Only this board's tagged records use the short lives and the store cap. A record of another board, or with no tag (saved before 0.24), is removed only after 30 days, whatever its state. A record of this board whose `updated` is more than a day ahead of the clock counts as expired, so a clock that was wrong once does not keep it for good; a record whose block is on the board is never removed for its age or its date. Right before it deletes a record the plugin reads it again and keeps it if it was written since. Right before the delete, the board check compares `progress.md`'s time and size with those taken when it was read; a writer paused partway through the file with its time and size unchanged gets past that check. The keys that belong to a removed record go with it: the prompt receipts of an agent (`agentPrompt:<session>:…`), the completions the person confirmed (`completion:…`) and the journal lines a session could not write (`pendingJournalBad:<session>`). The plugin removes records by age and, past 1.5 MB, oldest first (never one whose block is on the board), and counts what it removed (the records, not the keys that went with them) in one store value, `prunedCounts`: an object keyed by UTC day, `{ "2026-10-22": { "agent": 3, "mirror": 1 } }`, holding the last 7 days. The pane adds the inbox turns from `dropped.log` for the same days and shows the total in one line, only when it is more than zero. After a cap pass that tried its removals leaves the store at or over 1.5 MB, `storeCapHeld` saves only its time; another cap pass reads no records for six hours. A pass skipped while the board was busy sets no hold. A store under the cap lets that hold go. Nothing in `progress.md` changes.

## Language

The pane speaks English (`en`), Traditional Chinese (`zh-TW`) or Simplified Chinese (`zh-CN`). The language sets every word the pane draws, and also the words its writer puts in the file. Reading does not depend on it: the parser accepts the keywords of every language (`截止` and `due`; `背景`, `Context` and `Background`), and ask kinds are worked out from Chinese and English words alike. A file written in one language reads the same in another. Each session picks its own language, so one file can hold blocks written in different languages.

The language is the first of these that names a supported language, `auto` and unknown values skipped: the plugin's `language` setting; the choice stored by `/progress lang en|zh-TW|zh-CN` (`/progress lang auto` removes it); Claude Code's own `language` setting; the `LANG` environment variable. If none does, it is English. It is settled when the session starts and again after `/progress lang`.

What the pane's writer puts in the file, by language:

| | `en` | `zh-TW` | `zh-CN` |
|---|---|---|---|
| Title of a file the pane creates | `# Project progress` | `# 專案進度` | `# 项目进度` |
| First `>` line of a block, by `state`: `working` | `Claude is working` (another agent's block: its name, e.g. `Codex is working`) | `Claude 正在做` (另一個 agent：它的名字，例如 `Codex 正在做`) | `Claude 正在做` (另一个 agent：它的名字，例如 `Codex 正在做`) |
| `waiting` | `Waiting for your next message` | `等你回覆` | `等你回复` |
| `done` | `done` | `完成` | `完成` |
| `ended` | `session ended, can be taken over` | `對話已結束，可接手` | `对话已结束，可接手` |
| Pull request in that line | `PR #482 · CI running` | `PR #482 · CI 跑中` | `PR #482 · CI 运行中` |
| Background line | `> Context: …` | `> 背景：…` | `> 背景：…` |
| Due note from quick add | `> due MM-DD` | `> 截止 MM-DD` | `> 截止 MM-DD` |
| Title of a new archive file | `# Progress archive` | `# 進度封存` | `# 进度归档` |
| Title of a new journal file | `# Work log` | `# 工作日誌` | `# 工作日志` |
| Block with no title, empty journal field (also in the pane) | `(unnamed)` | `（未命名）` | `（未命名）` |
| Project with no name (in the pane and in archive headings) | `(uncategorized)` | `（未分類）` | `（未分类）` |
| Quick-add project when not in a repository | `To do` | `待辦` | `待办` |
| Note of a step you answered in its own session | `answered, waiting on Claude` | `你已回覆，等 Claude 處理` | `你已回复，等 Claude 处理` |

## Waiting steps and ask kinds

A `[?]` step is a question for the person. The pane gives each one a kind, which labels it and decides how urgent it looks. The kinds:

| Kind | Label: English · zh-TW · zh-CN | The person is asked to |
|---|---|---|
| `confirm` | Confirm · 確認 · 确认 | Say yes or no. |
| `choose` | Choose · 選一個 · 选一个 | Pick one of the options. |
| `input` | Input · 填資料 · 填资料 | Type something in: a value, a name, a path. |
| `do` | Do · 動手 · 动手 | Do something themselves, often by running a command. |
| `review` | Review · 看一下 · 看一下 | Look at something, often at a link, and say if it is fine. |
| `wait` | Waiting · 等別人 · 等别人 | Nothing for now; someone else has to answer first. The person ticks it when it has arrived. |
| `reply` | Reply · 回覆 · 回复 | Reply in general. The default. |

The label comes from the language of the pane that shows it (`[Confirm]` in English, `〔確認〕` in Chinese); it is never written into the file, and the kind itself does not depend on the pane's language.

A session's own questions are listed first, then the others'. Within each group, questions the person can settle now (`confirm`, `choose`, `do`, `review`) come before `input` and `reply`, and `wait` comes last.

**What the person can do from the pane.** For the Claude session that owns the pane, each kind has its buttons (yes/no, one per option, copy the command, open the link, a reply box); a press is sent back to that session as a prompt. For a block written by any other session, the pane shows the question, its kind and its agent, and says to answer in that session: it cannot reach it. For a hand-kept step, the pane offers one button that ticks the line to `[x]` in the file.

### How a writer sets the kind

**From Claude Code,** a `TaskUpdate` (or `TaskCreate`) `metadata` object:

| Key | Value | Effect |
|---|---|---|
| `waiting` | `"you"` (also `"user"`, `"me"`, `"human"`, `"person"`, `"使用者"`, `"用户"`, `"我"`, any case) | Step is `[?]`. |
| `handoffTo` | Nonempty recipient name | A confirmed owner-declared transfer is written as `[-]` with its recipient. A later explicit `status: "pending"` or `"in_progress"` reclaims it; passive TaskList refresh preserves it. No message delivery is implied. |
| `waiting` | `"run"`, or any other value that is not empty | Step is `[>]`. |
| `why` | One line | The note after ` — `. If `why` is missing, `reason`, `question` and `note` are tried in that order. Always give `why`. |
| `ask` | `confirm`, `choose`, `input`, `do`, `review`, `wait` or `reply` (lower case) | The kind, in the owning session's pane. Any other value is ignored and the kind is worked out as below. |
| `options` | Array of strings | The choices for `choose`. |
| `command` | String | The command for `do`. |
| `link` | String | The link for `review`. |
| `blocked` | A reason, or `true` for none | Step is `[!]`, with the reason as its note. Wins over `waiting`. |

A key set to `null` clears it (`false` and `""` also clear `waiting` and `blocked`). Clearing `waiting` also clears `why`, `ask`, `options`, `command` and `link`. Marking the step completed clears all of it. In the session that set it, the person's own message marks every open `waiting: "you"` step answered, and a pane button marks the step it answers when pressed. An answered step keeps what Claude set but is written as Claude's to do, with the note for an answered step in the pane's language (see [Language](#language)), until Claude sets `waiting: "you"` again, the step's subject or note changes, or a turn ends on a question the pane puts on that step. A notification, a scheduled prompt, another session's message or a turn with no typed text is not an answer. In the file a step is written as `[x]` completed, else `[!]` blocked, else `[?]` waiting on you, else `[>]` waiting on a run, else `[~]` in progress, else `[ ]`.

If one update declares both a handoff and `waiting: "you"`, the final handed-off task stays closed and does not renew its question revision. Passive TaskList reloads preserve both the recipient and revision. A later explicit open ask renews only that question.

Only the note, and the agent's own list of choices as the `<!-- options=… -->` line described under "Steps and marks", travel through the file. `ask`, `command` and `link` stay in the owning session, so another session's pane works the kind out again from the words of the note, counting a valid `options=` list as the owning session counts its `options` (below) and leaving a refused one the reply box only. Write the note as a plain sentence that carries the question.

**From any other agent,** word the note (the text after ` — `; if there is no note, the step text) so the rules below find the kind. In this section "the words" means the note, or the step text when there is no note. The pane tries the rules in this order and takes the first that matches. Matching ignores letter case. The owning Claude session uses the same rules when `ask` is missing or invalid, and also counts the metadata it was given: two or more `options` make a `choose`, a `command` a `do`, a `link` a `review`, each at its place in the order.

| # | Kind | Matches when |
|---|---|---|
| 1 | `wait` | The note starts with `waiting for`, `waiting on`, `wait for`, `等`, `在等` or `等待`. With no note, the step text is tested the same way. |
| 2 | `choose` | The step text holds `A or B` followed by `?` (or `？`); when it does not, the note does. The step text is read first, and the first of the two that gives two options is used (`options` given by the owning Claude session win over both). A note that holds no choice but asks a yes/no question, holds a link or a command, or opens by asking for a look or an action decides the kind instead, so a stray `or` or `還是` in the step text does not make a `choose`. "Opens" means the note starts with the word, after an optional `請`, `请` or `please`, and for an action also an optional `在`, `到`, `去` or `幫我` (`帮我`). A look: `看一下`, `看看`, `檢查`, `確認一下`, `過目` (simplified forms too), `review`, `take a look`, `look at`, `check`. An action: `跑`, `執行`, `按` (not `按照`), `點` (simplified forms too), `run`, `install`, `click`, `open`, `paste`, `set up`, `log in`, `login`, `sign in`. An English verb counts only as a whole word (`click-through` does not); `take a look` and `look at` are matched as written. `or` must be a whole word (`還是`, `还是` and `或是` also work). The second option is what follows the first `or` that has a `?` after it, up to that `?`. The first option is the clause just before that `or`: the text before it is split at `，` `,` `：` `:` `；` `;` and `。`, empty pieces are dropped, the last piece is taken, and a leading `要`, `用`, `選` or `是` is removed. Both options must be non-empty and at most 24 characters, or the rule does not match. |
| 3 | `confirm` | Any of: the words end with `嗎`, `吗`, `可以嗎`, `好嗎`, `要不要`, `可不可以`, `是否` or the word `ok?` or `okay?`, optionally followed by `?` or `？`; the words start with `shall I`, `should I`, `can I`, `may I`, `is it OK` or `ok to`, or with `可以`, `要不要` or `能不能`; or the words are an English yes/no question: they start with one of the whole words `is`, `are`, `can`, `could`, `should`, `shall`, `may`, `do`, `does`, `did`, `will`, `would`, `ok`, `okay`, `push`, `merge`, `deploy`, `ship`, `delete`, `remove`, `proceed`, `continue`, `go ahead`, `approve`, `publish` or `release`, hold no `?` except the last character, and end with `?` (not `？`; trailing spaces are ignored). |
| 4 | `review` | The note or the step text holds an `http://` or `https://` link (the link is kept), or the words hold `review`, `check`, `look at`, `take a look`, `看一下`, `看看`, `檢查`, `確認一下`, `過目`, `預覽`, `校對` or `讀一下` (simplified forms too), anywhere in a word. |
| 5 | `do` | The note or the step text holds a command in backticks (the command is kept), or one of the verbs `run`, `push`, `install`, `click`, `log in`, `login`, `sign in`, `create`, `open`, `paste`, `set up` (or a Chinese one such as `跑`, `執行`, `按`, `點`, `建立`, `安裝`, `設定`, `貼`) starts within the first 8 characters of the words. An opening `please`, `請`, `在`, `到`, `去` or `幫我` is not counted. The verb need not be a whole word. |
| 6 | `input` | The words hold the word `key`, or `token`, `path`, `which`, `where`, `what`, `how many`, `name of`, or a Chinese word such as `提供`, `給我`, `告訴我`, `哪個`, `多少`, `什麼`, `路徑`, `帳號`, `金鑰`, `網址` (simplified forms too), anywhere in a word. |
| 7 | `reply` | None of the above. |

Writing tips that follow from the table:

| To get | Write | Not |
|---|---|---|
| `confirm` | `- [?] Deploy build 214 — Deploy it to staging, OK?` or `Should I deploy it to staging?` or `Deploy it to staging?` (it opens with `deploy`) | `Staging build looks fine?` (becomes `reply`: no opener from the list); `Deploy it to staging, OK` (no `?`); `Deploy it to staging, OK？` (full-width `？` after `OK`) |
| `choose` | `- [?] Key lifetime — 24 hours or 7 days?` or `- [?] Database — Which one: SQLite or Postgres?` or `- [?] Rollout — Flag first, or everyone?` | `Use SQLite or Postgres?` (the first option becomes `Use SQLite`); `24 hours or 7 days` (no `?`); `Ship it behind a flag first, or to everyone?` (the first option is 27 characters, so there is no `choose`; it opens with `ship` and becomes `confirm`) |
| `do` | ``- [?] Seed the database — run `make seed` on your machine`` | |
| `review` | `- [?] Check the preview — https://example.com/preview` | |
| `input` | `- [?] Staging credentials — send me the staging API key` | `paste the staging API key` (opens with `paste`, so it becomes `do`) |
| `wait` | `- [?] Recommendation letter — waiting for Prof. Lee to reply` | `Prof. Lee has to reply` or `Still waiting for Prof. Lee` (the note must start with the phrase; both become `reply`) |

Chinese works the same way: `可以推到 main 嗎？` is a `confirm`, `用 win rate 還是 Elo？` a `choose`, `先用旗標給部分人，還是直接全部開？` a `choose` with the options `先用旗標給部分人` and `直接全部開`, `在本機跑 setup.ps1` a `do`, `等王教授回覆` a `wait`. The words are matched in Chinese (Traditional and Simplified) and English whatever language the pane speaks.

**Known limits of the words.** These are heuristics, and a wrong kind only changes a label and an order; the step is still listed.

- Only some words must be whole words: `or`, `key`, `ok?`, `okay?`, and the English openers of `confirm`. The others are found anywhere in the text: `Checkout the branch` is a `review` (it holds `check`), `Prune old branches` and `Opening hours` are `do` (they hold `run` and `open` within the first 8 characters), and `whatever` is an `input` (it holds `what`). The verbs for `do` are matched without a word boundary.
- A choice has two options. `X or Y or Z?` gives the options `X` and `Y or Z`. `A, B or C?` gives `B` and `C`: the text before the comma is dropped. Write two options.
- The English yes/no check needs a plain `?` as the last character and no other `?`. `Is this OK for production? Or should I wait?` is a `reply`.
- `Press`, `type`, `enter` and `send` are not verbs for `do`. Put the command in backticks: that gives `do` unless an earlier rule (a choice, a yes/no question, a link, `check` or `review`) matches first.

## Worked example

Two projects, two agent blocks and a hand-kept task. The Claude block has a pull request, the Codex block has a nested list, and the job-search task is written by hand.

```markdown
# Project progress

## checkout-service (payments)

<!-- auto session=2be48af2 agent=claude state=waiting updated=2026-10-16T14:32:05.123Z resume=2be48af2-6193-5040-aacc-e0546d6784f1 dir=%2Fhome%2Fana%2Fcheckout-service pr=482 ci=pending -->
### Make the payment webhook idempotent
> Waiting for your next message · fix/webhook-retry · PR #482 · CI running
> Context: Duplicate charges happen when the provider retries a webhook; one delivery must charge once.
- [x] Reproduce the duplicate charge
- [x] Add the idempotency key table
- [~] Wire the key into the handler
- [?] Key lifetime — 24 hours or 7 days?
- [>] Integration suite — waiting for CI on PR #482
- [ ] Update the runbook
<!-- /auto session=2be48af2 -->

## metrics-exporter

<!-- auto session=9c41d0e7 agent=codex state=working updated=2026-10-16T14:40:12Z -->
### Move the exporter to the new client library
> Codex is working · branch codex/new-client
> Context: The old exporter drops labels, so dashboards show gaps.
- [x] List the metrics the old exporter emits
- [~] Port the counters
  - [x] request_total
  - [~] error_total
  - [ ] retry_total
- [?] Staging credentials — send me the staging API key
- [ ] Compare the output with staging
<!-- /auto session=9c41d0e7 -->

## Job search

### Summer internship at Northwind
> due 2026-10-31
> Referral from Priya. Recruiter is Sam.
- [x] Update the resume
- [?] Recommendation letter — waiting for Prof. Lee to reply
- [>] Application portal — submitted, waiting for the confirmation email
- [ ] Follow up after one week
```

How the pane reads it:

- `checkout-service (payments)` is the project of a session in the repository `checkout-service`. The Claude block is `waiting`, so the pane lists its `[?]` step under "Waiting on you". That step is a `choose` with the options "24 hours" and "7 days". The block's `pr=482 ci=pending` is the pull request and the state of its checks. Its background is the `Context:` line.
- The Codex block is `working`, so the pane words it `Codex is working` and shows the label `Codex` beside it. Its 7 steps are counted flat, 2 of them done; the three nested steps count like any other. Its `[?]` step is an `input` (the words hold `key`). The pane lists it as a question to answer in the Codex session.
- The job-search task is hand-kept. It is due `2026-10-31`, so it moves to "due soon" once that is 14 days away. Its `[?]` step is a `wait`: the pane offers one button, and pressing it changes the line to `[x]`. The other note, "Referral from Priya. Recruiter is Sam.", is its background.
- The Claude block's first note (`Waiting for your next message · …`) is for people reading the file. The pane's own writer puts the state, branch and pull request there, in the pane's language (this is the English form). The pane does not read it.

## Writing a block from another agent

Use the absolute board path printed by setup and send JSON on stdin:

```sh
node "/absolute/path/from/setup/agent-board.mjs" --report --agent codex
```

```json
{"title":"Check the installer","project":"Example project","state":"working","steps":["- [x] Read setup","- [~] Run tests"]}
```

Use your own known agent name and the exact session binding provided by the host. `--codex-report` is the same command for existing integrations. See [report binding](CODEX.md#open-and-report); an unbound session must not fall back to hand edits while the command is available.

Keep titles and steps to one line of at most 120 characters, linking to detail. Never extend a finished step; add new work as a new step. At write time the report command keeps the first 119 Unicode characters plus `…` when text exceeds 120; a step's `- [ ] ` marker is excluded from the count. The full title and affected steps are saved to this month's journal before the shortened block is written. Quoted overflow entries do not count as completed steps. JSON output adds `cut`, the number of shortened titles and steps. The command accepts 1–40 steps, with the existing 500-character input validation.

### Manual fallback when the report command is missing

Only when the command is missing:

1. Read `progress.md`, or start an empty file. Read the file again right before every write.
2. Make an 8-character id once per session, for example 8 hex characters from your random source. Keep it for the whole session.
3. Find `## <repository name>`. If it is not there, add it at the end of the file.
4. Write the start marker with `session`, `agent=<your name>`, `state=working` and `updated=<now, UTC, ending in Z>`. Add `pr` and `ci` if you know them. Leave out `resume` and `dir`: the pane writes them from an agent's own hook report.
5. Write `### <title>` naming the outcome, then a one-line `> ` status, then `> Context: <why this work exists>`.
6. Write the whole plan as steps, the one you are on as `[~]`. Mark any step that needs the person `[?]` and give it ` — <one line>` worded as in [Waiting steps and ask kinds](#waiting-steps-and-ask-kinds).
7. Write the end marker with the same id.
8. After each step, re-read the file, replace your block (start marker to end marker) with a new copy, set the step's mark, set `updated=` to now, and write the file as [Concurrent writers](#file) says. Touch nothing else.
9. When you hand control back to the person with steps left, set `state=waiting`. When you start again, set `state=working`.
10. When every step is `[x]` (or `[-]`), set `state=done` and update `updated=`.
11. If you stop for good with steps left, set `state=ended`. If you cannot tell that a session ended, do nothing: after 12 hours without a write the pane shows the block as stopped.

People may also write a plain hand-kept task (a `###` with steps) under a project. It shows in the pane, but it has no state and never shows as stopped. Once all its steps are `[x]` or `[-]`, it counts toward the archive after three days under the observation and upgrade rules above. In 0.24.1 scheduled sweeps only count it; explicit archive actions can move it at once.

## Versioning

This is version 1. The file carries no version field. What the version means is the set of rules above, as read by the parser in `hooks/parse.ts` (and, for the notes of a task, by `hooks/view.ts` and `hooks/ask.ts`).

A change to this page must keep every file that is valid today valid and read the same way. New metadata goes on the start marker or in an optional standalone hidden comment, where readers that do not know it ignore it. New visible marks, states and line shapes are not backward-compatible and need a new version. Contributors: see [CONTRIBUTING.md](../CONTRIBUTING.md).

Question source copies use additive companion storage: progress-questions-source-<SHA-256-of-exact-bytes>.json contains version 1, an unresolved/resolved/archived disposition and the scoped question incarnation/source record, with the source fields described above. Resolved receipts apply only to that exact ID; receipts written by Resolve include `resolvedAt`, the UTC resolution time in milliseconds since the Unix epoch. Writers keep and read back the immutable content-addressed copy before inbox cleanup or explicit archive; readers enumerate the folder and merge captures with the mutable index. A file is named by the hash of what it holds, so a reader keeps what it has read and reads a file again only when its size or modified time moves. End events are connection evidence, never answer evidence, including same-batch/end-only questions and multiple asks per owner. Keep this entire family with identity, acknowledgement and retired/consumed proofs in backups. The pane's archive (session start, hourly, the pane's tidy and its Archive button; the board script's `--tidy` never prunes these files) keeps the newest 16 capture files, 16 retired proofs and 16 consumed proofs by modified time, and removes an older one only when the ledger or a newer file already holds everything it holds: a capture only when the ledger holds its question with all the capture adds and either the question is resolved and retired or a newer capture of the same kind covers it (of an open question's copies that read as the same copy, only the newest is kept as the copy every poll looks for, and it covers the older ones); a proof only when no ledger record, capture, migration key or acknowledgement still refers to it. A file that may be the only record stays, so the count can exceed 16. One sweep removes at most 200 files; a board with more waits for the next sweep. Nothing is removed unless the ledger, captures, proofs and acknowledgement list all read cleanly; the files are then read again, not taken from what a poll remembered. Corrupt/unreadable captures refuse cleanup and new hides. Those rules cover captures and proofs. The same archive also keeps only the newest three torn ledgers (`progress-questions.json.torn-<milliseconds>-<writer>`, the copies a writer sets aside when the ledger holds NUL bytes or is not complete JSON), newest by the time in the name (a name with no time, moved aside by hand, by the file's own time), and none over a week old, whatever the other files hold, and removes an older one only while it still holds such text, since a failed put-back leaves a whole ledger under that name; and it removes a temporary copy that an interrupted write left (`progress-questions.json.tmp-*` from the pane, `progress-questions.json.*.board-tmp` from the board script) only once it is more than a day old and the ledger itself parses, since with no readable ledger that copy may be the only complete one. These count toward the same 200 files a sweep removes. FORMAT v1 progress.md is unchanged.
Exact producer provenance uses opaque SHA-256 hashes of the original filename plus exact input bytes, with complete redacted producer payload retained separately in the record. Resolution receipts keep these revisions through projection; replaying an already resolved raw revision cannot create a new question. A new file/content revision remains observable independently of heartbeat time.
An immutable archived disposition records explicit user intent to move the retained source aside. Retained questions from stopped, ended or done sessions that are not displayed with their task stay under Older unanswered questions; other unexpected source loss retains its normal age partition, including prominent unknown/future clocks. Questions of stopped sessions that are displayed with their task are listed there as well, so the stopped-sessions line in Waiting counts every one of them exactly once. Neither disposition resolves the question.
A known producer token and normalized question words bind a resolved incarnation. Replaying that exact token/content cannot create another unanswered incarnation or a current waiting action. An explicit renewed producer revision or substantively changed question remains observable. A question with no producer token is resolved only by an explicit Resolve, which binds its normalized words to its task: the resolution ends when the agent ticks or removes that step or the task is renamed, and the same words can then ask again. Renaming the task brings its resolved no-token question back.
