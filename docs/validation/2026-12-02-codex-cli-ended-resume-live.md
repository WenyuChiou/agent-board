# Codex CLI: a board answer to a session the daemon ended, live check, 2026-12-02

**Repeated on 2026-12-09 on the final head of #2131, `8547b774`: see [the repeat](#repeat-on-2026-12-09-head-8547b774) below.** The 2026-12-03 repeat on `363e0f1f`, with the shipped routes, and the first run, at `7b31c00c` with a live-check switch, follow it.

## Repeat on 2026-12-09, head 8547b774

Verdict: **PASS for 1 to 3** on Codex CLI 0.172.0 (its daemon 0.172.0 too), local stand-in model, Windows 11, Node 22.23.2. Three board answers were sent through the page's API: each reached the model once and was acknowledged, two by `codex exec resume` and one by the daemon. One more `exec resume` was refused by Codex as archived and sent nothing. Nothing ran twice.

| Item | Value |
|---|---|
| Board | #2131 at `8547b774`; its page and hook worker installed by `setup`, hooks trusted by `--codex-trust`; the shipped routes (no `AGENT_BOARD_ROUTES` in the page's process, checked) |
| Codex program | `AGENT_BOARD_CODEX_BIN` named a test-only pass-through that runs the real CLI with the same arguments and handles and logs each call; armed once for scenario 3, it first ran `codex archive <id>` |
| Test home | one short temporary folder for every process: Codex's and the board's homes, config, temp and data folders, `CODEX_HOME` and `CODEX_SQLITE_HOME` included, checked before any window opened; deleted afterwards, with no process left running from it |
| Windows | a console host per window; "closed" means its console host, then its `codex.exe`, then its shell were ended; the daemon kept running |

The `exec resume` count is 3 in the pass-through's log and 3 in the process log. The stand-in had 6 requests in all, 3 of them the board's answers, each once and each with its ACK. Each delivered answer appears once, as one user item, in its session's rollout.

| Scenario | Result | What happened |
|---|---|---|
| 1. Window closed, one answer | PASS | The row read ended with the daemon's mark 60.1 s after the close, and the `Codex CLI resume` connection was offered about 2 s later. The answer was claimed 1.3 s after it was sent: one `exec resume`, acknowledged 5.5 s after the claim (surface `Codex CLI resume`, one hop). The row then read waiting, with no mark |
| 2. Reopened with `codex resume <id>` and a prompt, then an answer | PASS | After the prompt's turn the row read waiting and the daemon's connection was offered. The answer went by the daemon's surface, once, acknowledged 4.2 s after it was sent; no `exec resume`. With the window closed again, the row read ended with the daemon's mark 60.9 s later and the resume connection came back |
| 3. Clean stop with an answer queued on the resume side, then a restart | PASS | The pass-through ran `codex archive` before the real `exec resume`, which Codex refused with its archived line (exit 1, nothing asked of the model); the answer went back queued with its text. After `codex unarchive`, the board was stopped with `agent-board stop` while the answer was still queued and its connection still registered. With no board running, the store held the answer queued with its text and a leave stamp written 0.5 s into the stop: the goodbye was saved before the store closed. The board started again about 22 s later took the answer over 6.2 s after its start: one `exec resume`, acknowledged, one hop; no other run in the next 20 s |

Also seen: for the answer in scenario 2 the send's reply named the line `afterWait`, and the store read `now` once it was claimed. `codex app-server daemon stop` left one daemon process (`pid-update-loop`) running in the test home; it was ended by hand.

Not covered by this repeat: which of the stop's waits held the goodbye in scenario 3 (the connection was still registered when the stop began, so it may have been the close `kill()` starts rather than a goodbye already under way; the two tests of case row 46 on #2131 cover the latter); the answer's state between the restart and the claim (read from the store between the stop and the restart instead); who ran each hook (no hook capture, the row's daemon mark only); answers pressed on the page (sent through its API); a real model; the close button; Linux, macOS, the editor extension, `--no-daemon`.

## Repeat on 2026-12-03, shipped routes

Verdict: **PASS for A to F and for the refusal part of G** on Codex CLI 0.172.0, local stand-in model. Eleven board answers were pressed: nine reached the model once each and were acknowledged, seven by `codex exec resume` and two by the daemon; two `exec resume` runs were refused by Codex as archived and sent nothing; one send to an archived row was refused and not queued. Nothing ran twice.

| Item | Value |
|---|---|
| Board | the pull request's branch at `363e0f1f`; its page and hook worker installed by `setup`, hooks trusted by `--codex-trust` |
| Routes | the branch's own; the page's process had no `AGENT_BOARD_ROUTES` (checked in its environment) |
| Codex program | `AGENT_BOARD_CODEX_BIN` named a test-only pass-through program that runs the real CLI with the same arguments and handles. For G alone, armed once per run, it first ran `codex archive <id>`, so Codex's own archived refusal came after the board's last look |
| Test home | as in the first run, `CODEX_SQLITE_HOME` included; deleted afterwards |

Each answer that was delivered appears once, as one user item, in its own session's rollout and in no other; the `exec resume` count was taken from the pass-through's log and, separately, from the process log (9 each); 28 stand-in requests in all, 9 of them the board's answers, each with its ACK.

| Scenario | Result | What happened |
|---|---|---|
| A. Window closed, two answers | PASS | Close to the daemon's shutdown of the thread 60.02 s; to `SessionEnd` 60.64 s, run by the daemon. Row ended with the daemon mark, card with a box. Each answer: one `exec resume`, acknowledged about 5 s after it was claimed. After the run the row read waiting with no mark; the second answer went the same way |
| B. `/exit` | PASS | Unload 60.07 s after `/exit`; one run, acknowledged |
| C. Sent in the 60 s, no window open | PASS | Queued on the daemon's surface; taken by the resume side 0.7 s after `SessionEnd`; one run, acknowledged; no daemon turn |
| D. Reopened with `codex resume <id>` and a prompt, then an answer | PASS | By the daemon's surface, once, no `exec resume` |
| E. `/archive`; `codex archive` after an unload; a send right after it | PASS | Card Stopped, no box, no run. After `codex archive` the card lost its box 0.4 s later. A send held in the page and let go right after `codex archive` was refused (409, "Could not send…") and nothing was queued |
| F. Window open and listed | PASS | By the daemon's surface, no `exec resume` |
| G. Codex's archived refusal after the last look, then `codex unarchive` (two runs) | PASS, see notes | Each: `exec resume` exit 1, nothing asked of the model, no hook ran, the answer back in the queue (not `uncertain`). After `codex unarchive` the connection came back about 60 s after the refusal, and the answer left queued was taken over and ran once, acknowledged; in run 1 a new answer then ran once too |

Notes on G: the 60 s is the board's look-up of a history file it found missing, asked again a minute later (`scripts/codex-sessions.ts`); with no look between the archive and the unarchive it is the 30 s writer wait (tested). The answer left queued keeps the board's leave rule: it would be refused at the 10-minute limit; taken over before that, it ran once. The pass-through handed Codex's error output to the board unseen, so the exact refusal line is read from the outcome: any other exit 1 output is read `uncertain`.

Not covered by the repeat: a second writer held for over 30 minutes (tested with an advanced clock); when the box came back on the page in G (the claim time bounds it); a click on the card in the 0.4 s after `codex archive`; daemon or board restarts; `/new`, `/clear`, `/delete`, Ctrl-C; the terminal board and `--json` lines; other languages; a real model; the close button; Linux, macOS, the editor extension, `--no-daemon`; the 10-minute refusal. The press note after Send read the desktop app's words for these answers; fixed after this run (the card's own line was right).

## First run, 2026-12-02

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
