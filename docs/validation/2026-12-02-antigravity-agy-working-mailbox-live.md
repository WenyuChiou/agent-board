# Live run: a board message to a working interactive Antigravity CLI (agy TUI) session

Date: 2026-12-02. Part of #365 (`docs/dev/plan-0.26.0.md`, section B2 and E1).

Question: when a message is sent from the board page while an interactive `agy` TUI session's turn is running (`state=working`, with no `StopWait` hold active), does the board accept it on `line: nextTurn` (`hooks/receivers/hook-mailbox-antigravity.ts`), and where does it go in — both when `StopWait` takes it as that turn ends (`Stop`) and when `StopWait` does not take it and the next turn's `PreInvocation` takes it from the mailbox?

- **Host:** Antigravity CLI (`agy`) 1.5.22, interactive TUI (`--prompt-interactive` / `-i` over Windows ConPTY). Windows 11, Node 24.
- **Where:** two separate throwaway test homes (`HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR`, `CLAUDE_CONFIG_DIR`, `CLAUDE_PROGRESS_FILE` isolated in temporary folders) and synthetic project folders with synthetic prompts only. Real home directories, sessions, and boards were not touched.
- **Run by:** Antigravity (`antigravity`, local), 2026-12-02, US Eastern.

## Steps

1. Installed hooks in each fresh test home with `node scripts/setup-agent.mjs --agent antigravity --lang en --apply`.
2. Started the installed board server with `agent-board.mjs --serve --no-open --idle-minutes 5` and opened a local page session (`GET /open/<key>`, then `GET /api/board` with `x-board-visible: 1`).
3. Started Turn 1 in interactive `agy` TUI (`agy -i "<synthetic multi-sentence prompt>"`) under a `120x32` ConPTY.
4. Once `GET /api/board` showed the session row in `state=working` on surface `agy TUI` with `holds: []`, verified the row offered `canSend: true`, `send: "mailbox"`, `line: "nextTurn"`, and sent a synthetic message through `POST /api/act` (`type: "message"`) while Turn 1 was still running.
5. Observed delivery in two cases:
   - **Case 1 (`StopWait` takes the message as Turn 1 ends):** let Turn 1 complete cleanly (`terminationReason: "NO_TOOL_CALL"`), so the second `Stop` handler (`StopWait`, `scripts/hook-delivery.ts`) took the queued message at `Stop`, returned `{"decision":"continue","reason":...}`, continued the turn, and recorded the model's `ACK` at the continued turn's `Stop`.
   - **Case 2 (`StopWait` does not take it; next turn takes it from the mailbox):** cancelled Turn 1 mid-stream with `Esc` in the TUI after queueing the message, verified the message stayed `status: "queued"` after Turn 1 stopped, then reopened the same conversation for Turn 2 (`agy --continue -i "Synthetic test: go on."`) so Turn 2's `PreInvocation` hook claimed and delivered the message into Turn 2's context.
6. Ran `agent-board.mjs --stop`, closed the ConPTY sessions, and removed the temporary test homes (`0` processes left).

## Case 1 — `StopWait` hands over as the turn ends (`Stop`)

Before sending during Turn 1, `GET /api/board` reported on the working row: `canSend: true`, `send: "mailbox"`, `line: "nextTurn"`, `holds: []`, mailbox surface `agy TUI`.

| Time (ET) | Elapsed | Stage |
|---|---|---|
| 17:32:12 | 0.00 s | Turn 1 started in interactive `agy -i` TUI |
| 17:32:19 | 6.28 s | Sent synthetic message Alpha via `POST /api/act` (`HTTP 200`) while Turn 1 was `working` (`holds: []`) |
| 17:32:40 | 27.30 s | Turn 1 reached `Stop`; `StopWait` claimed Alpha, continued the turn, the model replied with `ACK`, and `Stop` Handler #1 settled the receipt as `acknowledged` (`line: "nextTurn"`, `hops: 1`, `error: ""`) |

- Message id prefix: `AB-acc91af1…`
- `hook-errors.log`: `0` lines.

## Case 2 — `Stop` does not take it (turn cancelled mid-stream); next turn takes it

Before sending during Turn 1, `GET /api/board` reported on the working row: `canSend: true`, `send: "mailbox"`, `line: "nextTurn"`, `holds: []`, mailbox surface `agy TUI`.

| Time (ET) | Elapsed | Stage |
|---|---|---|
| 17:34:52 | 0.00 s | Turn 1 started in interactive `agy -i` TUI |
| 17:34:56 | 4.53 s | Sent synthetic message Beta via `POST /api/act` (`HTTP 200`) while Turn 1 was `working` (`holds: []`) |
| 17:35:09 | 17.79 s | Sent `Esc` to the TUI during active streaming to cancel Turn 1 |
| 17:35:13 | 21.81 s | Turn 1 stopped without `StopWait` hand-over; `/api/board` confirmed Beta remained `status: "queued"` (`line: "nextTurn"`) |
| 17:35:39 | 47.40 s | Started Turn 2 on the same conversation (`agy --continue -i "Synthetic test: go on."`); Turn 2's `PreInvocation` hook claimed Beta from the mailbox and injected it into Turn 2 (`status: "accepted"`, `line: "nextTurn"`, `hops: 1`, `error: ""`) |

- Message id prefix: `AB-da4b6992…`
- `hook-errors.log`: `0` lines.

## Result

**PASS for the `working` route (`line: nextTurn`) on `agy TUI`.** With `SURFACE_IDS.antigravityTui` recorded on `routes.working` in `hooks/receivers/hook-mailbox-antigravity.ts`, the board offers Send (`Queue` / `nextTurn`) to a working `agy` TUI session when no `StopWait` hold is running. A message sent during a turn goes in no later than the next turn — handed over as that turn ends when `StopWait` runs cleanly (Case 1, `acknowledged`), or kept queued across an interrupted turn and handed over by `PreInvocation` at the start of the next turn (Case 2, `accepted`) — unless it settles as Unsure under the standard mailbox claim/restart rules (`docs/MESSAGING.md`).
