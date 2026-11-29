# Codex app and Codex CLI: a turn-end hook that waits for the board's answer (route H, spike S3), 2026-11-28

For #1840 (plan-0.26.0 L5, spike S3). Run by the maintainer's PM session (Claude Code, Claude Opus 5.5) on the owner's computer, in the kept test home (`docs/validation/PARITY-CHECKLIST.md`), by computer use; at the owner's word his own Codex app was quit first, and he trusted the probe's hooks in the app himself. Windows 11, Codex desktop app 26.1120.6357.0 (Microsoft Store package), model GPT-6.2-Sol (light effort), one scratch project. All prompts were synthetic. Session ids, turn ids and folder paths are left out. Times are US Eastern.

## What ran

No board code. For this run the kept home's Codex hooks file held only a probe, and the board's seven hooks were set aside and put back after:

- `Stop` (timeout 700 s): logs what Codex hands it, then waits for a press file. The press file's text is the board's answer; the hook prints `{"decision":"block","reason":"<answer>"}`. On the second `Stop` of a turn (`stop_hook_active` true) it prints nothing. A "nothing" mode waits the same way and prints nothing.
- `UserPromptSubmit` and `Interrupt`: log the event, its turn id and the first words of the prompt.

The app listed the three hooks under Settings → 掛鉤 → 使用者設定 as waiting for review; the owner chose 全部信任. Before that, a turn ran with no hook at all. The app noted one problem: it clamps the `Interrupt` hook's timeout to 3 s. It took the `Stop` hook's 700 s.

## Rows

| Row | What was done | What happened |
|---|---|---|
| A1 | A turn ends; the press comes 23 s into the wait | The `Stop` hook started about 1 s after the reply. During the wait the reply was on screen and the app showed the turn as running (Stop button, spinner on the thread). After the press, the answer showed as a message on the person's side marked "Hook 反饋", in the same turn (same turn id), and the model replied to it. The second `Stop` ran and printed nothing |
| A2 | The person types a message about 11 s into the wait; the press comes about 24 s later | The typed message showed in the window at once, but the app held it: no `UserPromptSubmit` and nothing written to Codex's session file until the hook ended. Then Codex wrote the board's answer, then the typed message (about 1 s later, `UserPromptSubmit` fired for it, same turn id), and the model gave one reply, which followed the typed message |
| A2, no answer | The same, with the hook printing nothing | The same hold. When the hook ended, the typed message went in, in the same turn id, and a new `Stop` wait started |
| A3 | The person presses Stop about 15 s into the wait | The hook's process was ended at once (no exit line, no heartbeat after 10 s). `Interrupt` fired about 1 s after the press with the same turn id. The window read "你已在 20 秒後停止" |
| A4 | The person closes the window (to the tray) 10 to 15 s into the wait; the press comes 31 s in | The hook kept waiting; the answer went in and the model replied, as in A1. Reopened the normal way, the window showed both |
| A4, quit | The person quits the app (Ctrl+Q) 10 to 15 s into the wait | The hook's process was ended at once (no exit line); no `Interrupt` fired; no process of the app was left (only Windows' Codex sandbox service). On the next start the app resumed that turn by itself: a new turn id, no new message, the model answered again, and a new `Stop` wait started |
| A5 | The press comes 600 s into the wait | The hook was still waiting at 600.4 s; the answer went in, in the same turn, and the model replied 1.2 s later. The second `Stop` printed nothing. The hook used 60 MB |
| Timeout | The wait after the A4 restart, with no press; the probe gives up at 60 s and prints its default answer | Codex waited the full 60 s and took the hook's output in the same turn |

Also seen: after most turns the app sends its own request for a suggested next message ("This is an app-generated request for a suggested next user m…"). `UserPromptSubmit` fires for it with a new turn id, and `Interrupt` follows 2 to 5 s later. Each wait used 58 to 60 MB of memory.

## Codex CLI rows

Later the same evening, Codex CLI 0.167.0 on the same computer, in the same kept home with the same probe and the same trust, run as `codex --no-daemon -s read-only -a never "<prompt>"`. A script ran it in a pseudo console, typed into it and pressed its keys; nobody typed by hand. The CLI took the trusted hooks without asking. Three runs, at 21:31, 21:45 and 21:49; the probe gave up after 120 s.

| Row | What was done | What happened |
|---|---|---|
| C1 | The person types a message and presses Enter about 9 s into the wait; the press comes about 12 s later | The CLI showed the message under "Messages to be submitted after next tool call (press esc to interrupt and send immediately)". No `UserPromptSubmit` and nothing in the session file until the hook ended. Then the board's answer went in (shown as "Blocked by hook" with the answer), the typed message followed (`UserPromptSubmit` 0.8 s after the hook ended, same turn id), and the model gave one reply, which followed the typed message. The second `Stop` printed nothing |
| C2 | The same with Tab instead of Enter | The CLI showed the message under "Queued follow-up inputs"; no event during the wait. The model replied to the board's answer and the turn ended; then the queued message ran as a new turn |
| C3 | A message typed with Enter about 11 s into a wait nobody answered (the next prompt of the script, which landed in the wait of C2's queued turn) | Held about 110 s with no event; when the probe gave up and printed its default answer, the message went in after it, in the same turn |
| C4 | No typing; the press comes 20 s in | The answer went in, in the same turn, and the model replied |
| E1 | Enter, then Esc 4 s later, as the CLI's hint says | The CLI read "Model interrupted to submit steer instructions". `Interrupt` fired within 2 s of the Esc with the old turn id, and the hook's process was ended (no exit line). The typed message then ran as a new turn (`UserPromptSubmit`, new turn id) and the model replied to it. The script's press, meant for the ended wait, was taken by the new turn's wait |
| E2 | Esc alone, about 8 s into the wait | `Interrupt` fired within 2 s with the same turn id; the hook's process was ended (no exit line, no heartbeat after it); the CLI read "Conversation interrupted" |

The first row of the 21:45 run was meant to be E1, but the script typed nothing (a fault in the script); it ran as a second C4. Hook and session times are from the probe's log and Codex's session file. The script logged its key presses on its own clock, which matches the probe's log to about 0.5 s.

## Result

**FAIL on S3 item 4, in the app and in the CLI: no host signal that the person typed during the wait.** Both show a message typed with Enter but hold it until the `Stop` hook ends; no hook event and no write to the session file happen before that. So the hook cannot withdraw the board's answer when the person answers in the window or the terminal (#1840's second Done-when line, plan principle 5). Both answers reach the model, the board's first and the person's last. In each such run the model followed the person's; nothing makes that certain. In the CLI the one way the typed message runs alone is Enter followed by Esc (E1): the turn is interrupted, the hook's process ends before it prints, and the person's message runs alone. That needs the person to press Esc, so it is not the signal item 4 asks for.

Per the plan (Q3, owner decision C of 2026-11-27): route H stays off for the Codex app and the Codex CLI, which ship as a named FAIL and go to the next re-plan. The other S3 items:

| S3 item | App | CLI |
|---|---|---|
| 1. Longest wait | The app took a 700 s `Stop` timeout; a 600 s wait delivered (A5) | 120 s waits only; a longer one not run |
| 2. Same turn, once | Yes: one continuation, same turn id; the second `Stop` printed nothing | The same (C1, C4) |
| 3. What the window shows | The reply, then "running" until the hook ends; the answer appears marked "Hook 反饋" | The reply, then "Running hook" with a timer until the hook ends; the answer appears under "Blocked by hook" |
| 4. Typed signal | **None** (A2) | **None** (C1, C2, C3); Enter then Esc ends the wait instead (E1) |
| 5. Killed before the claim | Stop button: process ended, `Interrupt` with the turn id (A3). Quit: process ended, no `Interrupt`, and the turn resumes with a new turn id on the next start (A4). Killed after the output: not run | Esc: process ended, `Interrupt` with the turn id (E1, E2). Quitting the CLI during the wait: not run |
| 6. Runs in a row | Five continuations across the run went in (A1, A2, A4, the timeout, A5), with A2's control, A3 and A4's quit between them; none failed | Six continuations across the three runs went in; none failed |
| 7. Memory at ten waits | One wait at a time: 58 to 60 MB each; ten at once not run | One wait at a time: 58 to 59 MB each |

## What a later route would need to handle

- A quit during the wait ends the hook with no `Interrupt`, and the restarted app opens a new wait under a new turn id for the same thread.
- The app's own suggestion requests fire `UserPromptSubmit`, so a typed-input check that reads that event must tell them apart.
- In the CLI, Esc ends the wait and the person's message starts a new turn with its own wait (E1). An answer must be bound to the turn id it was asked for, or it lands on the next turn.
- In the CLI, Tab queues the message for the next turn, so the board's answer goes first (C2).

## Not covered

- The editor extension.
- A kill after the hook wrote its output; ten waits at once; a wait longer than 600 s in the app or 120 s in the CLI; quitting the CLI during the wait; typing by hand in a terminal window.
- The board's own hooks: these runs used a probe in their place.
