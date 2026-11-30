# Antigravity CLI (`agy`): the card reads `now` while the turn-end hold is live (#2045, rows 1-3)

Date: 2026-11-30. Part of #2045 (`docs/dev/plan-0.26.0.md`, L6). Board built from the pull request's head.

## Host

- Windows 11, Node 24.14.0, Antigravity CLI (`agy`) 1.5.20.
- An isolated throwaway test home (`HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR` pointed into a temporary folder), hooks installed with `agent-board setup --agent antigravity --lang en --apply`, the board started with `--no-open`. Synthetic prompt only; no real session, sign-in file or project was read.
- A script stood in for an open board page: it asked `GET /api/board` every 0.5 s with `x-board-visible: 1` and a page id (`x-board-page`), and wrote down the Antigravity card's line and the board's live holds each time they changed.

## Run

`agy -p "Ask me this one question and nothing else: Blue or green?"`, nothing answered on the board.

| Time after `agy` started | What the board showed | What happened |
|---|---|---|
| 0.1 s | no card | |
| 41.0 s | card `Blue or green?`, line `nextTurn`, no hold | The reporter (`Stop`, first command) wrote the question to `progress.md`. |
| 46.6 s | line `now`, one hold | The hold (`StopWait`, second command) saw the page and made its first look with its session's mailbox. |
| 74.8 s | line `nextTurn`, no hold | The hold reached its 28 s cap and its last look said it ended; the card went back at once, not after the 6 s alive window. |

Result: **PASS** for rows 1 and 2 of the #2045 case table. Row 3 (another session, the IDE surface, a malformed id) is covered by the tests in `tests/antigravity-stop-route.test.mjs` and `tests/messaging.test.mjs`; one agy session was run here.

## Found on the way

- `agy` 1.5.20 waits for ever with no output, even for `--help`, when it is started from a shell whose standard input and output are pipes, or inside a pseudo console that such a shell started. Started in a console window of its own (or a pseudo console whose driver has its own console), it runs at once. Later live checks start `agy` that way.
- In a fresh test home the interactive TUI (`-i`) opens first-run screens (a colour scheme, then the terms and a data-sharing choice) before any prompt; `-p` skips them. Checks that need keys typed into the TUI (#2045, A2) need those screens passed first.
