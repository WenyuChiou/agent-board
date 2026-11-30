# Codex CLI: a board answer to a closed terminal window, live check, 2026-11-30

For #2037, after #2054 built the Codex CLI resume receiver (off until a route record). Verdict: **FAIL on Codex CLI 0.172.0.** When a Codex terminal window's processes end (the window closed), the daemon unloads the thread about 60 s later and, as it does, runs the board's `SessionEnd` hook: the board marks the session ended, so the resume receiver never takes the answer and `codex exec resume` never runs. The open-window daemon route passed, and an answer waiting while the window was reopened was delivered once, by the daemon route. The route stays off. The question of how to go on is on #2037.

The model was a **local stand-in**, not a real model, as in [the 2026-11-26 daemon delivery run](2026-11-26-codex-daemon-delivery-live.md). Codex itself (the CLI, its daemon, the daemon's unload, `codex resume`) was the real 0.172.0 binary. The window was closed by ending its processes, not with its own close button (Setup, Closing). No thread ids, nonces, tokens or home-folder paths are written here.

## Versions and setup

| Item | Value |
|---|---|
| Codex CLI | 0.172.0 |
| Daemon | 0.172.0, the copy the CLI installs under the test home; the interactive `codex` started it itself (`daemon_auto_start = true`) |
| Board | `main` at `1dc8603a` (#2054), set up into the test home with `agent-board setup --agent codex --home <test home> --apply`, then `--codex-trust --apply`; the page with `--serve --no-open` |
| Route switch | for the board page only, `AGENT_BOARD_ROUTES` named a file holding `main`'s routes with the `Codex CLI resume` surface added to Codex's idle live route (line `reopen`, record "live check (not recorded yet)"), as in [the 2026-11-26 CLI stop run](2026-11-26-codex-cli-stop-live.md). Nothing else was changed |
| Test home | a short folder of its own holding HOME, USERPROFILE, APPDATA, LOCALAPPDATA, CODEX_HOME, TEMP, TMP and XDG_*; proxies pointed to 127.0.0.1:9. Its `config.toml` named the stand-in as the model provider (`wire_api = "responses"`, no key), trusted the scratch project folder, and turned hooks on. No real Codex or board home was read or written, and no credential was copied; `CODEX_SQLITE_HOME` was most likely not pointed into the test home, so Codex's sqlite state may have gone to the real Codex folder (not checked; see [the later run](2026-11-30-codex-sessionend-unload-live.md#also-seen)) |
| Model | a local stand-in on 127.0.0.1 that streams a Responses API answer: `ACK <nonce> ok` when the board's delivery asks for one, otherwise `ok`; it logged each request's last user text |
| Window | a classic console window (`Start-Process powershell`), then `codex "Reply with ok."` or `codex resume <id> ...` in the scratch project folder |
| Closing | the window would not close on `WM_CLOSE` or `SC_CLOSE` sent to it, so its console host was ended, then the `codex` and PowerShell processes left without a console; the daemon was left running |
| Answers | typed into the session's card on the board page and sent |
| System | Windows 11 10.0.26200, Node 22.23.2 |

The test home first sat in a long folder: the daemon would not start there ("path must be shorter than SUN_LEN"), and a short link to it made the board's hook trust step fail, so the run used a short real folder.

## Runs

| Run | Window | Result |
|---|---|---|
| 1 | open, thread listed | **PASS.** The card read that the answer goes out within seconds while the window is open; queued until its current wait ends; claimed 2 s after Send, the stand-in got the board's text once, ACK 9 s after Send. Store: surface `Codex daemon`, line `afterWait`, acknowledged, one hop; card Read. No `codex exec` process |
| 2 | closed after one turn | **FAIL.** 61 s after the window's processes ended, as the daemon unloaded the thread, the board's `SessionEnd` ran and the row went `ended`; the card moved to Stopped (its resume hint: resume the conversation in Codex and submit one prompt there to reconnect), with no message box. At the same moment the board's daemon connection closed; no Codex row was left that was not ended. No `codex exec resume` ran |
| 3 | closed while an answer waited, then reopened | **PASS, by the daemon route.** Sent with the window closed and the thread still loaded: queued on the daemon surface. When the daemon unloaded the thread, `SessionEnd` ended the row again; the answer stayed queued (left by its connection) and was not handed to the resume surface. `codex resume <id>` alone did not reconnect the row in 40 s; `codex resume <id> "Reply with ok."` did: after that turn the daemon route claimed the answer in 1 s and its ACK came 3 s later. The stand-in log and the session's rollout hold each board answer exactly once. No `codex exec` process |

## What it shows

- Codex CLI 0.172.0 runs `SessionEnd` when the daemon unloads a closed window's thread. The board reads that as the session's end, which is the moment the resume receiver of #2054 is meant to take over, so it has nothing to take. #2054's case table rested on the opposite (its table writer's question 1, from the 2026-11-26 run 4).
- The board's daemon connection closed when the last Codex row ended; with no connection the resume receiver then reads every thread as unknown (no fresh listing), which would also keep it from acting.
- Reopening never delivered twice.
- The interactive TUI writes `originator` `codex-tui`; a `codex exec` run writes `codex_exec`.
- Each first turn also sent the model a title request, not a board message.

## Not covered

- A real model: the stand-in answers everything, so this run shows routes, receipts and counts, not a model's reply.
- A window closed with its own close button: the console was ended by process.
- An answer run by `codex exec resume` from the board, its folder and its ACK: the route never reached that point.
- Linux and macOS, the editor extension, `--no-daemon`.
