# Claude Code in the desktop app's Code tab: board replies, live check, 2026-12-02

For #1842 (PR #1879). Verdict: **PASS for S1-1 to S1-8** on a prototype of the fix; S1-0 was not run on its own. Finding the tab through the session's surface list failed live, so the fix finds it by the app's entry point instead (below).

Session ids, message ids, ACK codes, tokens and folder paths are left out.

## Host

| Item | Value |
|---|---|
| System | Windows 11 Home, Node 24.14.0 |
| Host | the Claude desktop app for Windows, Code tab, running Claude Code 2.1.322; the tab's default model |
| Candidate | the PR branch merged with `main` at `07119ccd` (local), plus the entry point check, installed under a renamed plugin version (`0.25.1-c1879r`, then `-c1879s`, which only added read-only probe keys to the plugin's store) |
| Pushed fix | the same check, plus the child-session guard below; the guard was checked by tests, and the probe showed the tab's own session does not carry what it looks for |

## Setup

- The candidate was installed only in a test folder, at project scope, from a copy under a renamed marketplace. The person's own plugin was off in that folder; their own settings and plugin were not changed. The folder set `CLAUDE_PROGRESS_FILE` to its own progress file.
- **Board page:** the candidate's generated board script, `--serve --no-open`, on that progress file, with `AGENT_BOARD_ROUTES` naming a routes file that adds `Claude Desktop Code` to Claude's idle and working routes (record "live check (not recorded yet)"), as in [the 2026-11-30 Codex runs](2026-11-30-codex-cli-closed-window-live.md). Opened in the desktop app's built-in browser pane; each message was typed into the card's own box and sent with its own button.
- **Sessions:** Code tab sessions in the test folder, started from another Code tab session with the app's start-session tool. The person typed in them where a case needed the person's own input.
- **Permission mode:** Manual (the default), except S1-7 (Bypass).

## What the tab's session shows a plugin

- `session.start` names no surface and says `isInteractive: false`, as a `claude -p` run does. The surface list showed `desktop` only now and then and was usually empty. When the app started the tab's session again while it sat idle, the list stayed empty, so the card fell back to a run with no receiver ("not connected"). The surface check in #1879 and in `main` (#2109) is not enough on its own.
- Every start kept `CLAUDE_CODE_ENTRYPOINT=claude-desktop`. The tab's own process has neither `CLAUDECODE` nor `CLAUDE_CODE_CHILD_SESSION`; Claude Code sets both only on the shells it starts, so a `claude -p` run started from the tab's Bash tool inherits the entry point but carries both.
- **Fix:** a session with entry point `claude-desktop` and neither variable registers as `Claude Desktop Code`, writes its questions, and is never held as a run. The surface check stays as a second way in.

## Cases

| Case | What | Result |
|---|---|---|
| S1-0 | baseline without the entry point check | **Not run on its own.** The surface-only build gave no card once the tab's session settled, the same check `main` has |
| S1-1 | a question turn with work | **PASS.** App card; the `[?]` line a few seconds after the turn ended; receiver registered. A question turn with a single Read makes no card, by design |
| S1-2 | reply while idle | **PASS.** The turn started under 1 s after Send; the reply began with the ACK line |
| S1-3 | framing | **PASS.** The session took it as the person's answer sent through the board |
| S1-4 | reply while working | **PASS.** Queued, then delivered once when the turn ended |
| S1-5 | Stop during a board-delivered turn | **PASS.** No second delivery, no stuck status. The next Send: the app refuses a plugin's prompt after a Stop until the person types, and the card read "Not delivered · stopped" with Send again; Send again queued it, and it was delivered once, with its ACK, after the person's own input |
| S1-6 | Manual mode | **PASS** (S1-2 and the S1-5 recovery) |
| S1-7 | Bypass mode | **PASS.** A new question card answered from the board started a turn with the ACK line |
| S1-8 | session archived | **PASS.** The card ended and moved to Stopped, Copy only, no live Send |

## Also seen (not changed here)

- A message from another session does not clear the app's stop, but it lifts the receiver's own stopped mark, so one more board Send is refused after it.
- The plugin's panel inside the tab still offered a question the board had already answered, so the same answer could go in twice (board and panel).
- An open board page kept "Answered" on a card that came back waiting with the same question, until the page was reloaded.
- One probe session's card read CLI and "not connected" for a while though its plugin held a receiver. Not explained.
- A failed mirror save drops that turn's summary, as on `main`.

## Not covered

- The pushed fix was not run live; see Host.
- The macOS desktop app.
- A session that ended: its route stays `none`.
