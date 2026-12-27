# Codex CLI: a board answer reaches an idle session at its next turn, 2026-12-26

For #1431 and #826 (Codex CLI). It repeats the idle route of [2026-11-12](2026-11-12-codex-cli-mailbox-live.md), whose record names no message id, on the 0.26.0 build. Run by the maintainer's PM session (Claude Code, Claude Opus 5.6) on the owner's computer, in the kept test home (`docs/validation/PARITY-CHECKLIST.md`): Windows 11, Codex CLI 0.177.3, the interactive TUI started with `--no-daemon`, model GPT-6.3-Astra. Board and hooks from `main` at `2d86a36c` (package 0.26.0), installed there earlier; Codex's settings in that home hold the trust of all seven hooks. No live-check switch was set: the route's own record opened it. Session ids, the ACK code, tokens and folder paths are left out. Times are US Eastern.

## Run

1. The board page started in the kept home: `agent-board.mjs --serve --no-open` (no page was running before).
2. Turn 1, a new interactive session in a scratch folder, in a real Windows pseudo-console: `codex --no-daemon -s read-only -a never "Synthetic test: ask me exactly one question, Blue or green?, and stop. Change no file."` That terminal was ended about a minute after the question.
3. On the page, in a headless Chromium that pressed the page's own buttons: Blue, then Send.
4. Turn 2: `codex resume --last --no-daemon -s read-only -a never "Synthetic test: go on."`

| Time | Stage |
|---|---|
| 23:13:13 | Turn 1 started; at 23:13:16 it asked "Blue or green?" |
| 23:17:38 | The first look at the page: the question was under Needs you, marked `CLI` and "Queued": "It reads this the next time you type in its window." |
| 23:22:29 | Blue sent from the page. The board stored message `AB-cdc39aa5…` as `queued`, line `nextTurn`, surface `CLI`; the card said "Queued · at its next turn", and Needs you went to 0 |
| 23:23:03 | Turn 2 started. Until then the message stayed `queued`: it woke nothing |
| 23:23:04 | The turn-start hook claimed the message, and the store marked it `accepted` in the same second, one hop |
| 23:23:06 | The model's reply: the board's `ACK <code>` line, then "Blue it is." |
| after | The page said "Nothing needs you" |

## Result

**PASS.** A message queued from the board while an interactive Codex CLI session was idle waited without waking it, and reached the model at the session's next turn through its turn-start hook. As on 2026-11-12 the store stayed `accepted`: a turn-start hook collects no ACK (`docs/MESSAGING.md`), and the model's ACK line shows that it read the message.

The record covers the idle route on the CLI surface only.

## Not covered

- What `main` changed in the mailbox after `2d86a36c`.
- A plain `codex` start, which may load the session in Codex's shared background service.
- A message sent while the session works ([2026-11-26](2026-11-26-codex-cli-stop-live.md)) or after it ended ([2026-12-02](2026-12-02-codex-cli-ended-resume-live.md)).
- Codex's desktop app and IDE extension, `codex exec`, Linux and macOS.
