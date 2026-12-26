# Codex without Claude Code

Node.js 18 or newer and a checkout of this repository initialize a local board without
Claude Code, its plugin, a login, or a transcript reader. Preview the exact paths first:

```sh
node scripts/setup-codex.mjs --lang en
```

After the user approves those persistent changes, apply the same plan:

```sh
node scripts/setup-codex.mjs --lang en --apply
```

This writes the standalone script and `install-codex.json` ownership record under `~/.agent-board/`, creates
an empty `progress.md` only if absent, installs the shared `$agent-board` skill, and adds
lifecycle handlers to `~/.codex/hooks.json` (or the existing `CODEX_HOME`). Unrelated hooks
are preserved. It does not change `CODEX_HOME`, `config.toml`, credentials, global AGENTS
instructions, shell profiles or startup services, and never trusts hooks. The shared
skill is also discoverable by other agents that read `~/.agents/skills`.

Use `--progress-file /absolute/path/progress.md` to keep an existing local board, including
one created by Claude Code. `CLAUDE_PROGRESS_FILE` is honored for compatibility. A fresh
Codex-only installation defaults to `~/.agent-board/progress.md`; `.claude` is not required.
`--data-dir`, `--home` and `--codex-dir` permit isolated tests; `--home` does not override
an explicitly configured `CODEX_HOME`. Installation is repeatable. Edited files are named
as conflicts and not overwritten. An exact old generated board skill at the standard path
can be upgraded. Invalid or unreadable JSON aborts setup. Bootstrap uses the committed
bundle, from a checkout or the npm package, and downloads no executable code itself; with
`npx`, npm downloads that package when you run it.

## Open and report

Invoke `$agent-board`. The skill opens the localhost interactive web board and, when asked
to track work, reports real steps after each change. On desktop a URL-opening tool can put
that web page in a panel. It is not a native Codex pane. In CLI another terminal can run:

```sh
node "$HOME/.agent-board/agent-board.mjs" --watch
```

The existing keyboard actions, web controls and clipboard actions are the same as the
standalone board. On Windows use the absolute path printed by setup. To report, the agent
passes minimal task summaries as JSON on stdin to the installed board path printed by setup:

```sh
node "$HOME/.agent-board/agent-board.mjs" --report --agent codex
```

```json
{"title":"Check the installer","project":"Agent-Board","state":"working","steps":["- [x] Read setup","- [~] Run tests"]}
```

Every board agent uses `--report --agent <name>` with the same JSON and binding rules.
`--codex-report` remains an equivalent alias for installed hooks and fallback instructions.
The command accepts 1–40 steps and retains the existing 500-character input validation.
Titles and step text on the board are limited to 120 Unicode characters, including a final
`…` when shortened; the Markdown step marker is not part of that limit. Full shortened
titles and steps go to this month's journal before the board changes, as quoted entries
that do not count as finished work. A saved report is always answered in JSON, so it needs no
`--json`; one with `--json` must name its conversation (`--session <id>`, or the id its host sets).
The answer includes `cut`, the number of titles and steps shortened.
A refused report exits 1 and says why in one sentence on stderr. A journal write failure
leaves the board unchanged and returns a failure.
Keep each step short, link to detail, and add a new step for new work instead of extending
a finished one. Agents must use the command; hand edits are allowed only when it is missing.

`--session` or `CODEX_THREAD_ID`, when supplied, binds to that exact thread. Otherwise the
command binds only when one recent working or waiting Codex hook record has the same cleaned
working-folder name. Older records without a folder and runs, weak or strong, are excluded; zero or
multiple candidates bind nothing. This lets a Codex App session report without the variable.
If no session binds, the command exits non-zero with one board sentence; the agent continues
its work without repeating that notice. `--session` is for explicit offline fixtures, not for
a skill to select another chat.
The block id is derived from the full thread id; its full ownership digest prevents a
short-id collision from overwriting another block. Only that block changes. Explicit
reports work in an existing desktop conversation. Skill discovery may need a new turn
or restart. Semantic steps are explicit reports made by the skill, not inferred by hooks.

## Automatic lifecycle status

Codex must review and trust the exact hook definitions before they run. CLI exposes
`/hooks`; use the desktop hook review UI when available. Never use a trust-bypass flag
to count acceptance. Restart or resume as required by that Codex version, and verify
actual hook execution independently on each surface.

`SessionStart`, `UserPromptSubmit`, `PermissionRequest`, `Stop`, `Interrupt` and `SessionEnd`
update activity directly without Claude summarizing an inbox. Turn-scoped events require
a turn id. Stale turns are rejected and recent repeated events are no-ops. Retired turn
ids and event keys are bounded to 128 and 256 per session. This protects lifecycle replay;
it is not an authenticated message-delivery channel.

A seventh hook, `PostToolUse` with the matcher `update_plan`, copies each plan Codex sets (its step text and status) into the session's steps through the same writer as `--report`, with no model call. It prints nothing. Grok Build's `PostToolUse` hook with the matcher `^todo_write$` does it from the tool's result, which holds the whole list after a merge call (nothing is written for a truncated, duplicate-id or empty result). OpenCode's plugin does it on the `todo.updated` event (top-level session only), and OpenClaw's plugin on `after_tool_call` for `update_plan` (skipped when the call failed or carries no plan); both send only each step's text and status, and neither adds a hook to the host's configuration.

A real resume/start and new prompt reactivate the same session's block. Changing reporters
or starting a follow-up task is not evidence that a session ended: never mark a legacy
block `ended` merely to avoid duplicate cards. Finish a completed task as `done`, and keep
unfinished work waiting. `ended` is reserved for observed session termination or an explicit
decision to stop that work permanently.

Hooks keep only selected metadata. Most ignore prompts, tool inputs and
permission decisions, and call no model. Codex, Grok Build, Cursor CLI, OpenCode and Antigravity CLI keep one thing
of the last assistant reply: its closing question, found as the Claude Code plugin finds a turn's (the last sentence
ending in a question mark on the last line, cut to one line). It shows under Needs you until a later work event
closes it. A board-only prompt keeps it waiting. The hook marks its question and approval steps done when they end,
then reuses their lines for later asks; ending a session leaves its question waiting. OpenCode fetches its last
assistant message on idle and passes its text to the board script. Antigravity's hooks carry no reply or title text, so
to replace the generic `Local antigravity task` title, the board performs a bounded read of the matching conversation's
title from the client's local summary file (`agyhub_summaries_proto.pb` or `jetbox_summaries_proto.pb`, skipping
foreign protobuf entries by wire length without decoding them, or `cache/conversation_metadata.json`, where the CLI JSON file
is parsed whole in memory and only the matching entry's title is kept) or, while untitled, only the clipped first
line (at most 48 display columns) of the first `USER_INPUT` entry from the first 256 KiB of its own
`transcript.jsonl` / `transcript_full.jsonl` (regular file only); and for closing questions, the last 256 KiB of that
transcript, ignoring an earlier reply if a newer user prompt has appeared. Nothing of hook stdin prompts, remaining prompt
lines, later prompts or replies other than the closing question is saved. These local client formats are undocumented and
were checked live on agy 1.5.2 and Antigravity desktop/CLI builds. A Stop the hook wrapper copied raw to its queue has no
question; one the reporter queued itself keeps its one line. Codex hooks open the
first record of the session's own Codex history file from `transcript_path` (the `rollout-<time>-<session id>.jsonl` file named for the
session; another session's file is never opened), at a session's start and at each prompt. The
file is read in pieces of 4 KiB until the one that holds the first line break, so up to 4 KiB
after the break is read into memory; only the bytes before the break are decoded, and of that
record they keep four short fields (`originator`, `source`, `thread_source`,
`parent_thread_id`, which for a helper may also be the one inside `source`) and nothing else.
Those fields say whether a person started the session:
a `codex exec` run, a helper thread, a subagent, a non-user `thread_source`, a
`parent_thread_id`, or a `codex_exec` / `codex_sdk` / `codex_mcp` originator proves a run.
A run that names its parent keeps its local session record but writes no block, row, run count or question.
A run that names none writes its block marked `origin=run`, which the board counts on the
"Background runs" line and draws as no row (#2272; [FORMAT.md](FORMAT.md#runs-an-agent-started)).
A weak hint, such as no history path, keeps the earlier marked-block behavior; a later strong
signal replaces it. Tidy archives a run's block at once only when its history names a parent.

A first explicit report without a hook record and the board script's tidy can also find
the session's own history under `CODEX_HOME/sessions/YYYY/MM/DD/` (or `--codex-dir`,
else the home's `.codex`). Lookup reads at most 60 directories, newest first, and uses the
same exact filename rule and first-record reader. Tidy checks at most 50 sessions, newest
block first, caching each result for that pass. An old run block, marked or unmarked,
moves through the normal archive path as soon as its record proves it is a run, including
a block with a question. Missing, unreadable or unrecognized history provides no run proof.
The optional Claude plugin sweep does not open history files and keeps its current age rules.
A permission event marks waiting; no output approves a tool or merge. `Stop` marks activity waiting, never conversation termination or task completion. Detailed steps and completion still come from explicit reports.
Disconnected or untrusted hooks cannot update activity; existing stale-time rules apply.

When another program holds `progress.md` locked, a lifecycle hook keeps trying for about
two seconds, then saves the event's metadata under `pending/` in the data folder and exits 0.
The next hook run on that board applies pending events first. A hook that runs out of
time saves the same selected metadata, with the working folder's full path (only
its name reaches the board), plus whether the prompt was a board request,
for the next hook to apply, never the prompt text. An explicit report still
fails and says it was not saved if the file stays locked. On Windows, a read-only
`progress.md` is not a lock: the hook fails and says so. If a queued event meets a disk or
permission error, it stays in `pending/` and every hook on that board fails with that error
until it is fixed; to drop that event instead, remove the oldest file in `pending/` that
names this board's file (as `progress`, or after `--progress-file` in a `.raw.json` entry).

A board takes saved events until 300 of its own are waiting (other boards sharing the data folder do not count); hooks that save at
the same moment can leave a few more, and an event that was saved is never dropped to get back under 300. A hook that finds 300
waiting drops its event and writes `REPORTER_QUEUE_FULL` to `hook-errors.log`; `agent-board --print` and `agent-board doctor` name
the queue from 240 on, and at 300 say that an event that comes in is dropped. A saved event keeps, besides its metadata, an approval's
command and description with secrets masked. The board script's own copy also keeps a reply's closing question, unmasked, as
before, and only while fewer than 64 files wait; from 64 on such an event is left to the hook worker's copy, which keeps the
status alone. Neither keeps a prompt or any other tool input.
The page does not show the queue yet.

On Windows, from Codex app build 26.1120.6357.0 on, a turn that ends with a question can take an
answer from a visible board page in the same turn. The card shows a countdown and
**Let go**. The wait ends 30 seconds after the page is hidden, after at most 600 seconds,
or when you press **Stop** in the app. If the wait ends without an answer, the card queues
the answer until you fully quit the app. See [Codex app delivery](MESSAGING.md#codex-app-same-turn-answers).

## Inspect, repair and remove

```sh
node "$HOME/.agent-board/agent-board.mjs" --codex-doctor
node scripts/setup-codex.mjs
node scripts/setup-codex.mjs --apply
node "$HOME/.agent-board/agent-board.mjs" --codex-remove
node "$HOME/.agent-board/agent-board.mjs" --codex-remove --apply
```

Doctor checks generated file hashes and hook definitions, querying Codex trust when a binary is supplied or discovered on PATH/LOCALAPPDATA, or inspecting config.toml when Codex is not available.
Reinstall repairs missing generated files; edited files or hooks require review. Removal
takes unchanged owned files, exact owned hook groups, their Codex trust entries,
an empty hooks config setup created, and empty folders setup made. Foreign hooks stay.
Your history stays: `progress.md`, `progress.md.last-good`, `progress-restored.json`, `progress-archive-*.md`, `progress-journal-*.md`, `sessions/`, `pending/`, `hook-recovery-*.json`, `hook-errors.log`, `progress-answered.json`, `progress-questions*.json`, `progress-seen.json`, `progress-run-cursor.txt`, `progress-page-state.json`, `progress-page-state-done-*.json`, `progress-inbox/` (`dropped.log`).
You can delete these by hand. Non-empty runtime `*-messages/` folders stay too.
Progress-based filenames follow your selected progress filename.
Older installations keep an inert `{"hooks": {}}` file and empty parent folders such as
`.agents/skills` because setup did not record creating them. Trust tables with extra lines stay. Codex's own `config.toml` stays. Close a test board with its Close
button before removal. An interrupted write may leave a lock: inspect the owning process
before removing that specific lock, rather than deleting the data directory.

## Separate acceptance

Record the commit and Codex version for each surface:

| Test | Codex CLI | Codex desktop |
| --- | --- | --- |
| Clean install without Claude, idempotent reinstall | Required | Required |
| `$agent-board` opens the interactive page | Required | Required |
| Terminal `--watch` keyboard actions | Required | Not a desktop pane |
| Real reports: working, waiting, blocked step, done | Required | Required |
| Trusted hooks fire without manually running the reporter | Required | Required |
| Restart preserves thread ownership and other tasks | Required | Required |
| Edited skills and foreign hooks survive setup/removal | Required | Required |
| Actual ACK from a disposable session | Separate confirmed test | Separate confirmed test |

`node --test tests/codex-local.test.mjs` uses disposable fixtures. It does not prove either
Codex host executed hooks. A page with a real report proves report-to-UI connectivity,
not automatic lifecycle hooks or reverse delivery.

Official schema and trust rules: [Codex hooks](https://learn.chatgpt.com/docs/hooks).

Installation and hook trust are separate. Agent-assisted trust needs one explicit user
confirmation for seven exact definitions, instead of asking the person to navigate a CLI:

```sh
node /path/to/installed/agent-board.mjs --codex-trust --codex-bin /absolute/path/to/codex --json
# After the person approves the displayed config.toml scope and seven hashes:
node /path/to/installed/agent-board.mjs --codex-trust --codex-bin /absolute/path/to/codex --json --apply
```

Without `--json`, both commands print one plain line for the person: what would be or was trusted, and the next step.

Resolve the actual executable; do not guess a desktop binary location. Preview does not
write. Apply requires an intact owned installation, rediscovers the same definitions,
and uses `hooks/list` plus `config/batchWrite` to merge only their `hooks.state` trusted
hashes into the user config. It preserves unrelated settings, disabled state and comments,
then reads trust back. It starts no model thread, reads no transcript and never uses the
invocation-wide hook-trust bypass. A changed definition needs a new preview and consent.

After an apply that Codex confirmed, `install-codex.json` keeps `codexTrust`: the Codex asked and what that
program is, the path and a hash of `hooks.json`, and the hash Codex reported for each hook. What the program is
comes from files only: for npm's `@openai/codex`, on every system, the launcher, the package's real folder and
version, the platform package's version and the native program that launcher runs (its real path, size and
modification time); for any other Codex, its real path, size and modification time. A later setup compares the
record with the Codex it would use now (`--codex-bin`, else the recorded one while it can still run, else the one
on PATH) and with the `trusted_hash` entries in `config.toml`, by reading files only. When the program and the
hashes all match and the plan leaves `hooks.json` as it is, setup leaves out the trust step and starts no program;
anything missing, unreadable or different counts as unknown, and the question says its yes asks Codex. A moved
Codex home, another Codex, an upgrade or a new native program reads as unknown; a record from before this shape
reads as unknown once. The record survives an update and is removed with the Codex install.

The record has two limits. A native program replaced by hand inside the same package version, with the same size
and modification time, reads as the same program, as does one replaced by hand behind an unchanged wrapper (such
as pnpm's shell shim). And the Codex that runs the hooks may not be the one setup
reads: the desktop app, an IDE's copy or another shell's PATH can use another Codex, with trust of its own. To see
what Codex itself trusts, run the doctor (`--codex-doctor`, under Inspect, repair and remove), which asks Codex.

This was tested against Codex 0.163.0-alpha.10.2 in an isolated child-process home, without
changing the real CODEX_HOME or credentials. The native test is opt-in via
`AGENT_BOARD_TEST_CODEX=/absolute/path/to/codex node --test tests/codex-local.test.mjs`.
If the host API does not support the operation, report that clearly and offer CLI `/hooks`
as the manual fallback. Do not invent a desktop review screen. When the host reports
`untrusted`, automatic progress remains disconnected. Trusted definitions still need a
real hook event to establish execution on each CLI/desktop surface.

## Cursor and OpenCode without a Codex or Claude session

The same bootstrap supports explicit targets, with the same preview/approval/apply flow:

```sh
node scripts/setup-agent.mjs --agent cursor
node scripts/setup-agent.mjs --agent cursor --apply
node scripts/setup-agent.mjs --agent opencode
node scripts/setup-agent.mjs --agent opencode --apply
```

Cursor uses `~/.cursor/hooks.json`, preserving unrelated flat hook entries. `sessionStart`
provides the host conversation id to the skill through session environment variables;
`beforeSubmitPrompt`, `stop`, `afterAgentResponse` and `sessionEnd` report lifecycle state.
Generation ids bind turns. Missing generation ids fail explicitly instead of silently
claiming equivalent support across Cursor IDE and CLI versions.

OpenCode installs `~/.config/opencode/plugins/agent-board-local.js` (plural `plugins`, as
the current official documentation specifies). Its event adapter reads session metadata,
skips child sessions, and calls `session.messages` only when a session goes idle, to pass the
last assistant reply to the board script, which keeps only its closing question. `session.status` has no
turn id, so its capability report explicitly lists that limitation. It also copies the
session's own todo list (`todo.updated`: each item's text and status only) into the board's steps. The plugin exposes
`agent_board_progress`; semantic reports bind to `context.sessionID`, not an id chosen by
the model. A minimal SDK stand-in tests the adapter, not OpenCode's actual plugin loader.

The script, board and skill are shared; each target has a separate ownership manifest.
Adding another target retains the selected board path. Removing one target retains shared
files while another installed target still needs them. Use `--agent cursor` or
`--agent opencode` with `--codex-doctor` / `--codex-remove`. The names of these maintenance
flags are retained for compatibility with the initial Codex entry. Never count another
agent's setup or synthetic fixture as live host verification.

Sources: [Cursor hooks](https://cursor.com/docs/hooks),
[OpenCode plugins](https://opencode.ai/docs/plugins/),
[OpenCode custom tool context](https://opencode.ai/docs/custom-tools/#context).

## Shared bootstrap for all listed agents

```sh
node scripts/setup-agent.mjs --agent all
node scripts/setup-agent.mjs --agent all --apply
```

The first command previews all nine targets before writing any integration file. After
approval, the second installs sequentially. `--agent auto` selects existing configuration
directories; this is discovery of candidates, not proof that a host binary is installed.
Explicit comma-separated targets are also accepted. This installs Agent Board integration
files, not the AI applications or their credentials. `--grok-dir` and `--hermes-dir` allow
isolating those targets without changing their environment variables.

All targets share one local progress file and the same report schema. A full session id is
namespaced by agent, so different agents do not overwrite one another. A bounded common
write lock preserves concurrent reports. Removing a target keeps shared files required by
another target. The generic explicit report command accepts `--agent <name>`; use only a
session id actually provided by that host, never a guessed name or a transcript scan.
Use `--report --agent <name>` for `claude`, `codex`, `gemini`, `cursor`, `grok`, `muse`,
`dot`, `hermes`, `openclaw`, `opencode`, `antigravity` or `deepseek`. Outside Codex, a
matching `AGENT_BOARD_AGENT` / `AGENT_BOARD_SESSION_ID` pair or an exact host-provided
`--session` binds the report; otherwise the same unique recent folder match is required.
An unbound report exits non-zero with one sentence and writes no block. Desktop-app Claude
and cloud bots still need a host-proven binding; accepting their names does not create one.

| Target | Native adapter in this change | Remaining limit |
| --- | --- | --- |
| Codex | Lifecycle hooks, thread and turn metadata | Host trust and live CLI/desktop verification |
| Cursor | Lifecycle hooks, conversation and generation ids | IDE/CLI parity needs live checks |
| OpenCode | Session status plugin and bound task tool | Status events have no turn id |
| Grok Build | SessionStart, Stop, SessionEnd | Coarse status; no working-turn event |
| Muse Code | Stop, SessionEnd | Coarse status; no working-turn event |
| Hermes Agent | Board, skill and four shell hooks installed | Hermes asks once to trust the hooks; native execution unverified |
| OpenClaw | Shared board and skill installed | Native adapter pending; no conversation grant added |
| DeepSeek Harness | Cordis lifecycle plugin with the session folder, an `agent_board` tool (open, report) and skill | Runs outside the shell sandbox; checked live on Windows in dsh web 0.2.2-rc.1, CLI and Desktop unchecked |
| Antigravity | Named native lifecycle hooks and board skill | No session-end event or turn fence; verify CLI/App/IDE separately |

Doctor's `--json` result distinguishes `installed`, `ready` and `connected`. Pending native adapters never
report ready; `connected` stays unverified until host execution is observed. Shared-file
tests are not evidence that every host discovered its adapter or accepted its hook schema.
This release is a common foundation; full multi-agent and desktop acceptance remains separate. See the [native CLI record](validation/2026-10-19-native-hooks.md).

Progress sharing is local file interoperability. It does not imply active-session messaging,
remote synchronization, a real dot connection, or tool/merge approval from ordinary replies.

The [connected-session messaging](MESSAGING.md) hub, which starts with the board page, provides a separate web
card reply action and host-adapter API. Its live connection and ACK acceptance are independent
of this progress integration. No receiving target is inferred from an agent name or card.
