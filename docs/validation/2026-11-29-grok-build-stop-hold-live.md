# Grok Build Stop hold: probe and live check

Date: 2026-11-29. Part of #1404 (owner decision: long hold plus the floor; case table rows 1-31).

## What was checked

A Grok Build turn that ends on a question stays open until the person answers on the board. The hold is a second
command in Grok's one `Stop` hook list, after the reporter. When an answer arrives it blocks the stop with the answer,
and Grok goes on in the same turn. An answer that finds no hold waits, with no 20-second clock, and goes in at the
session's next `end_turn` Stop (the floor).

## Host

- Windows 11, Node 24.14.0, Grok Build 1.0.62, interactive TUI in a pseudo console.
- An isolated test home (`HOME` and `USERPROFILE` pointed into it), synthetic prompts and answers only. The board
  script and hooks were installed from the branch build with `agent-board setup --agent grok --apply`; the files it
  replaced were copied aside first and put back after the run (byte-identical).

## Probe runs (hand-written probe hooks, before the branch build)

| Row | Check | Result |
|---|---|---|
| P1 | `-p` and `--single` | Same option (help text). |
| P2 | A `Stop` hook with `timeout: 3600` | Honoured past 600 s: the hook was alive at 602 s, blocked at 616 s, and the model went on with the answer. |
| P3 | Two commands in one `Stop` list | Run one at a time, in list order. |
| P4 | `Stop` input | `hookEventName`, `sessionId`, `cwd`, `workspaceRoot`, `timestamp`, `transcriptPath`, `promptId`, `permissionMode`, `reason`, `stopHookActive`, `lastAssistantMessage`, `backgroundTasks`, `sessionCrons`, with snake_case copies. No continuation count. |
| P5 | Blocking again and again | The 8th block is honoured, then Grok says the limit is reached and fires no further `Stop` for that turn. |
| P6 | Typing while a hook holds | Enter queues the typed prompt. Ctrl+C kills the hook; the session lives and the queued prompt runs. |
| P7 | `/quit` while a hook holds | Runs at once, kills the hook, fires a shutdown `Stop` (also killed) and leaves Grok's active-session list empty. |
| P8 | Who starts a hook, and Grok's list of open windows | Grok runs each hook command through `powershell.exe`, so the board script's parent is the board's hook worker and its parent the shell, neither of which ends with Grok. Hook env carries `GROK_HOME`, `GROK_HOOK_EVENT`, `GROK_HOOK_NAME`, `GROK_SESSION_ID` and `GROK_WORKSPACE_ROOT`. `$GROK_HOME/active_sessions.json` lists each open interactive window as `session_id`, `pid` (Grok's own process), `cwd` and `opened_at`; a `-p` run is not listed, and after `/quit` the list is `[]`. Every Grok on a session has the same `sessionId` and `GROK_SESSION_ID`, so neither tells two Groks on one session apart; the parent of the hook's shell does (P9). |
| P9 | Whose shell runs a hook (a probe hook on Grok 1.0.62, 2026-11-30) | In the open window, the parent of the hook's shell (`powershell.exe`) was the Grok pid on the list, and it started before the shell. In a `grok -p … -r <session>` run started while that window was open, the shell's parent was that headless Grok, which is not on the list; the run also fired a second `Stop` with reason `shutdown`. Reading the shell's row and its parent's took 2.2 to 3.8 s. |

## Live runs on the branch build

| Run | Steps | Result |
|---|---|---|
| L1 | Grok asks `Cat or dog?`; the hold starts; the person sends `dog` on the board card. | Delivered within 3 s; Grok went on in the same turn with `ACK <nonce>`; the card read Read. **Bug found:** the continuation `Stop` that followed held again, on the question that turn had just answered: until the next prompt the row still shows it. Grok showed its stop hooks running and queued the person's next prompt until Ctrl+C. |
| Fix | A `Stop` that ends a turn a hold continued (`stopHookActive`) takes an answer already queued, but never holds. | Case table row 7 and its test changed to match. |
| L2 | After the fix: Grok asks `Tea or coffee?`; the hold starts; the person sends `Tea` on the card. | Grok went on in the same turn with `ACK <nonce>`; the continuation `Stop` let go at once and Grok went idle. Store: `acknowledged`, line `stepEnd`, no error. Card: Read. |
| L3 | Grok asks `Milk or sugar?`; the hold starts; the person presses Ctrl+C (Grok: turn cancelled); then sends `Milk` on the card. | The card read `Queued · when its step ends` and still did after 30 s (no Unsure). The next prompt (`reply ready`) ended with an `end_turn` Stop that took the answer: Grok went on with `ACK <nonce>` and the store reads `acknowledged`, line `stepEnd`, no error. |
| L4 | On the build that finds the hold's own Grok through the process table (review round 5): Grok asks `Tea or coffee?`; the hold starts; the person sends `Tea` on the card. | The hold found Grok's process above it and held (Grok: `Running 2 stop hooks`). Delivered, then Grok went on in the same turn with `ACK <nonce>`; the continuation `Stop` let go at once. Store: `acknowledged`, line `stepEnd`, no error. Card: Read. The hook log gained no line (no `GROK_HOLD_NO_WINDOW`). |
| L5 | On the build with the owner gate (the redesign after #2053's round cap, 2026-11-30): Grok asks `Tea or coffee?`; the hold starts; the person sends `Tea` on the card. | The gate read the shell's row, whose parent was the listed Grok, and the hold held. Delivered; Grok went on in the same turn with `ACK <nonce>`. Store: `acknowledged`, line `stepEnd`. The continuation `Stop` found the board busy for its take (deferred, nothing taken); a deferral no longer goes to the hook log. The next step, an answer left queued while a nested `grok -p -r` run of the session stops, did not run: the test account reached Grok's paywall and the turn failed (`turn.terminal_failure`), with no `Stop` hook. The gate tests and P9 cover it. |

No hook error was logged during the runs.

## Not checked live

Covered by `tests/grok-stop-hold.test.mjs` and `tests/grok-stop-hold-faults.test.mjs` only: a claim lost to a board restart, a hook killed between the block and
the acceptance, two holds on one session, the hold's deadline and a late shell start, a Grok process that ends while its hook's shell lives, a hook shell that
is stopped while its worker lives, a hook whose own Grok has gone while another window on the session is open, another window leaving Grok's list, a board
whose lock cannot be read for a check or two, a row that stops waiting or cannot be read, a refused acceptance, a code saved by another hold during an ACK
pass, a nested `-p --resume` run's `Stop` with an answer queued or an ACK code saved, and the 8-block cap with the hold itself (P5 used a
probe hook). The shell's row was read live on Windows only (P9, L5). What Grok
does with a prompt queued during a hold after a board answer (P6 checked it after Ctrl+C) is not checked. Rows 21-22 of #1404 (an ended session) are a later
pull request, after #2044.
