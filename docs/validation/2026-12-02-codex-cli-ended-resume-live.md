# Codex CLI: a board answer to a session the daemon ended, live check, 2026-12-02

For #2037, after the owner's ruling (way 2). Verdict: **PASS on Codex CLI 0.172.0 for every scenario run below.** Nine board answers were sent: each reached the model once and was acknowledged, five by `codex exec resume` run by the board and four by the daemon. It follows the two records of 2026-11-30 ([closed window](2026-11-30-codex-cli-closed-window-live.md), [SessionEnd](2026-11-30-codex-sessionend-unload-live.md)).

The model was a **local stand-in**, not a real model. Codex itself (the CLI, its daemon, its hooks, `codex exec resume`, `/archive`) was the real 0.172.0 binary. No thread ids, nonces, tokens or home-folder paths are written here.

## Versions and setup

| Item | Value |
|---|---|
| Codex CLI and daemon | 0.172.0; the first terminal session started the daemon itself, and one daemon served the whole run |
| Board | the pull request's branch at `7b31c00c`, its page and its hook worker installed by `setup`, with hooks trusted by `--codex-trust` |
| System | Windows 11 10.0.26300, Node 22.23.2 |
| Test home | Codex's and the board's home, config, temp and data folders, `CODEX_SQLITE_HOME` included, all in one short test folder; checked before any window was opened; deleted afterwards |
| Windows | a pseudo console (`CreatePseudoConsole`); "closed" means it was closed |
| Answers | typed and sent on the board page |

**The live-check switch.** The routes had no record of this surface yet, so the page alone was started with `AGENT_BOARD_ROUTES`: this branch's own routes, with `Codex CLI resume` added to the Codex live entry's idle and ended routes (line `reopen`, record "live check (not recorded yet)"). A capture wrapper in front of the board's hook worker recorded each hook's input, environment names and process chain, and passed the input on unchanged.

## Runs

| Scenario | Result | What happened |
|---|---|---|
| A. Window closed, two answers | PASS | About 60 s after the close the daemon ran `SessionEnd` and the row read ended with the daemon mark; the board's daemon connection stayed open, as its only Codex row. The card had a message box and said the conversation is resumed on the computer and the turn runs in the background. Each answer: one `codex exec resume`, the board's text once in the stand-in's log (first answer: one request and the rollout, see Limits) and once in the rollout, acknowledged 7 to 8 s after Send. After the run the row read waiting, with no daemon mark; the second answer went the same way |
| B. `/exit`, one answer | PASS | As A: ended by the daemon 60 s later, one run, acknowledged |
| C. Answer sent in the 60 s before the unload, no Codex window open | PASS | Queued on the daemon's surface; the unload left it behind; the resume side had claimed it within 2 s of that; one run, acknowledged, not refused, no daemon turn for it |
| D1. Reopened with `codex resume`, one prompt, then an answer | PASS | The prompt made the row waiting; the answer went by the daemon's surface, once, with no `exec resume` |
| D2. Answer sent and window reopened at the same moment | PASS | Delivered once, by the resume route. After `r` (retry) in the reopened window the next answer went by the daemon |
| E1. `/archive` | PASS | The daemon's `SessionEnd` gave the row the daemon mark here too, but the history file was in `archived_sessions`: card Stopped, the reconnect hint, no message box, no resume promise, no run |
| E2. `codex archive` after an unload | PASS | Before: the box and the resume wording. After: as E1. No run |
| F. Window open and listed | PASS | The daemon's route, no `exec resume` |

The process log has five `codex exec resume` processes and five answers by that route.

## Which hooks ran where

`SessionStart`, the first prompt and `Stop` of a window's session, and the `SessionEnd` at the unload or `/archive`, ran under the daemon. The background run's own `SessionStart`, prompt, `Stop` and `SessionEnd` ran under the `codex exec resume` process, without the daemon mark and with the board's background-turn mark: the row went from ended to waiting.

## Also seen

- A window reopened while a background run holds the conversation opens read-only ("open in another app"); `r` in that window brings it back after the run. Nothing is lost or sent twice, and the board shows no line about it.
- With another session's Codex window open, an answer sent in the 60 s went by the daemon, once, though that window was not this conversation's. Not in this change.

## Limits and not covered

- A real model; a window closed with its own close button; Linux, macOS, the editor extension, `--no-daemon`.
- A reopened window that the daemon lists before an unclaimed answer is taken; a refused writer; an archived refusal at the spawn; an answer already queued when the conversation is archived; a direct API send to an archived row. Tests cover these with stand-ins.
- Daemon or board restarts, a missing daemon, `/new`, `/clear`, `/delete`, Ctrl-C (the earlier record's), more than one answer queued, the other languages' cards, and the 10-minute refusal.
- The stand-in was restarted after A's first answer to add the counting; that answer is counted by its one request and the rollout.
