# Codex CLI: can the board tell a daemon unload from a real end? Live check, 2026-11-30

For #2037, the first step of the maintainer's answer there (way 1): before any code, record for four ways a Codex terminal session stops what the board's `SessionEnd` hook is given, which process runs it, and what the daemon logs. Verdict: **not distinguishable on Codex CLI 0.172.0.** The `SessionEnd` the daemon sends when it unloads a closed window's thread has the same input fields and values, the same process chain and the same environment as the ones after `/exit`, Ctrl-C and `/new`. The reason is in Codex itself: with the daemon, `/exit` and Ctrl-C do not end the session. The terminal says it disconnected from the task, that running work continues, and how to reconnect with `codex resume`. Every one of those cases then reaches the board as the same daemon unload, 60 s later.

It follows [the first live check of the same day](2026-11-30-codex-cli-closed-window-live.md), with the same kind of test home and the same **local stand-in** model, not a real model. Codex (the CLI, its daemon, its hooks, the unload) was the real 0.172.0 binary. No thread ids, nonces, tokens or home-folder paths are written here.

## Versions and setup

| Item | Value |
|---|---|
| Codex CLI | 0.172.0 |
| Daemon | 0.172.0, the copy the CLI installs under the test home, started by the first terminal session itself (`daemon_auto_start = true`) as its child process |
| Board | `main` at `7715546c`, default routes (no `AGENT_BOARD_ROUTES`) |
| Model | a local stand-in that answers "ok"; one user turn per session |
| Window | a pseudo console (`CreatePseudoConsole`) running `cmd.exe /k codex "Reply with ok."`; nothing was typed into the person's own windows |
| System | Windows 11 10.0.26200, Node 22.23.2 |

- The test home was a short folder of its own. Codex's and the board's home, config, temp and data variables all pointed into it, including `CODEX_SQLITE_HOME` (see Caution). Codex's config there named the stand-in as its provider, with hooks and `daemon_auto_start` on. The board was installed there by `setup --agent codex --home <test home> --apply` and `--codex-trust --apply`.
- **Capture.** The installed hook file in the test home was replaced by a wrapper that, for every hook call, wrote the hook's input, its own parent chain from one process snapshot, and its environment variable names (values only for `CODEX_*` and `AGENT_BOARD_*`), then passed the input unchanged to the board's real hook. The hook command Codex trusts was not changed. Each capture took about 0.5 s, inside the 3 s `SessionEnd` timeout, and the board's hook returned 0 every time.
- Each session ran one turn, was idle at its prompt, and then was stopped one way. All of them ran on one daemon.

## Runs

| Case | How it was stopped | What the daemon logged then | `SessionEnd` |
|---|---|---|---|
| 1. Window closed | The pseudo console closed; `cmd`, Codex and the console host ended, the daemon was left alone | the client's connection reset | 60.0 s later, as the daemon unloaded the idle thread |
| 2. `/exit` | typed at the prompt | `thread/unsubscribe` | 60.0 s later, at the unload |
| 3. Ctrl-C | at the empty prompt; the first one already quit | `thread/unsubscribe` | 60.0 s later, at the unload |
| 4a. `/archive` | typed, then Yes in Codex's confirm dialog; the terminal stays open | `thread/archive`, then the thread shut down | at once (0.02 s) |
| 4b. `/new` | typed at the prompt; a new session started in the same window | `thread/start` (new), `thread/unsubscribe` (old) | 60.0 s later, for the old session |

No thread got a second `SessionEnd` (watched for more than 2 minutes after cases 2, 3 and 4a). The board marked all five rows ended.

## What the hook is given

The same in all five:

| Signal | Value |
|---|---|
| Input fields | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `reason`; no `turn_id`, `source` or model field |
| `reason` | `other` |
| `transcript_path` | the session's file under the test home's `sessions` folder (in 4a too: the hook ran before archiving moved the file) |
| Process running the hook | `powershell.exe -NoProfile -Command ...` (how Codex runs every hook), whose parent is the daemon |
| Above the daemon | the terminal session that started the daemon, already gone in every case. While that first window was open its hooks showed it; the other sessions' hooks never showed their own window, open or not |
| Environment | the same names in every daemon-run hook (`SessionStart`, `UserPromptSubmit`, `Stop` and `SessionEnd` of every session); `CODEX_*` values the same; no `AGENT_BOARD_*`. The daemon's environment is a copy of the first terminal's |

The only difference for case 1 is in the daemon's own log, a dropped connection instead of `thread/unsubscribe`, and the hook is not given it. It is likely not a sound sign anyway: a terminal that crashes or is killed would most likely drop its connection the same way (not tested here). Only `/archive` ended a session at once, and its hook input is the same too.

## The board's daemon connection

The maintainer asked whether the board's daemon connection must stay open while a Codex CLI row is idle with no window. **Yes**, for the resume route as built in #2054:

- Only a fresh daemon listing that leaves the thread out tells the resume receiver that the window has closed (`isListed` is `false`; with no connection or no fresh listing it is `undefined`, and `isDaemonsThread` keeps the thread on the daemon side).
- Today the board keeps its connection (`codex app-server proxy`) only while some Codex row is not ended. In this run it closed about 6 s after the last such row went, and reopened when a new one appeared. Since the unload's `SessionEnd` ends the row, the connection closes at the moment the resume route would need it, as in the first run.
- The daemon itself did not exit when idle: after case 1's unload it kept running for the 6 minutes watched, 3 of them with no client, took a new connection, and served the next session. It stopped only on `codex app-server daemon stop`. A longer idle time was not watched.

## Also seen

- **Without the daemon.** Two sessions started first from a process job that forbids background processes could not start the daemon, and Codex ran its app server in process instead. There `/exit` ran `SessionEnd` at once (`reason` `other`), and closing the window ran **no** `SessionEnd`: the row stayed waiting. These two were not counted as cases.
- **Caution for later test-home runs.** This computer's user environment sets `CODEX_SQLITE_HOME` to the person's own Codex folder. Pointing `CODEX_HOME` into a test home does not change it, so Codex's sqlite state may go to the real folder unless `CODEX_SQLITE_HOME` is set too. Here it was set into the test home for every counted case; one throwaway session before them, and most likely the first run of the day, did not have it set. Whether Codex wrote to the real folder then was not checked, so the first record's "no real Codex home was written" is not verified; the person's own folder is theirs to check.
- Codex 0.172.0's own commands that stop or replace a session: `/exit` and `/quit`, `/new`, `/clear`, `/archive`, `/delete`, `/fork`, `/resume`.

## Not covered

- A real terminal window closed with its close button (a pseudo console was closed here), and a real model.
- `/quit`, `/clear`, `/delete`, archiving outside the terminal (`codex archive`, the agent command center), and a daemon started by something other than a terminal session.
- Events on the board's own daemon connection (for example a thread unsubscribed or archived): only the hook's input, its process chain, its environment and the daemon's log were read.
- A daemon idle for longer than about 6 minutes.
- Linux and macOS.
