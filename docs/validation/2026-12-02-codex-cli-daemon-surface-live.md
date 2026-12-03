# Codex CLI Stop wait: the live checks before it goes back on, 2026-12-02

Live checks L1 to L3 of #2030. No session ids, tokens or home-folder paths are written here.

- **L1:** a plain `codex` terminal session runs its hooks inside Codex's background service, and `main` reads its surface as unknown. Nothing the hook is given tells that session from another client of the same service. A `--no-daemon` terminal reads as the CLI.
- **L2: PASS.** Ending `codex.exe` alone during a wait ended the board's hook processes with it, and an answer pressed afterwards stayed queued.
- **L3:** a waited answer reads Unsure for a moment (0.4 s in the run) before it reads Delivered. It is not lasting.

## L1: setup

- Windows 11 10.0.26300, Node 24.14.0, `main` at `6bc46da8`. The kept test home ([PARITY-CHECKLIST.md](PARITY-CHECKLIST.md)), with `CODEX_SQLITE_HOME` pointed into it; the real model, one one-word synthetic prompt per session, each session in its own console window.
- Codex 0.169.0 (the copy in the test home's service packages), 0.167.0 (the npm install) and 0.173.0. Starting the service by hand before run 3, Codex's own updater moved the test home's service copy from 0.169.0 to 0.173.0.
- Capture: a few lines put at the top of the installed board hook script recorded the hook's `CODEX_*` and `AGENT_BOARD_*` variable names, the two surface variables and the parent processes. The script was restored byte for byte; the hook command Codex trusts and `config.toml` did not change.

## L1: runs

`override` is `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`, `socket` is `CODEX_DAEMON_SHUTDOWN_SOCKET`. The middle columns are the history file's first record.

The last column is `main`'s `codexSurface` applied to the recorded values.

| Run | How the session started | `originator` | `source` | `cli_version` | override | socket | `main` reads |
|---|---|---|---|---|---|---|---|
| 1 | 0.169.0 `codex`, no service running: the terminal started it | `codex-tui` | `vscode` | 0.169.0 | unset | set | unknown |
| 2 | 0.167.0 `codex` while run 1's 0.169.0 service ran | `codex-tui` | `vscode` | 0.169.0 | unset | set | unknown |
| 3 | service started by `codex app-server daemon start`, then asked its version by the board's own `readDaemonVersion`, then 0.173.0 `codex` | `agent-board-codex-receiver` | `vscode` | 0.173.0 | unset | set | unknown |
| 4 | 0.173.0 `codex --no-daemon` | `codex-tui` | `cli` | 0.173.0 | unset | unset | CLI |

**Which process runs the `Stop` hook:** in runs 1 to 3 the service (`codex app-server --listen unix:// --managed-daemon`), through `powershell.exe -NoProfile -Command`; in run 4 the terminal's own `codex.exe`, the same way. `UserPromptSubmit` ran the same way in every run.

## L1: what it shows

- The three history fields of a service session belong to the service, not the terminal: `originator` is the name its first client gave (run 3: the board's own version probe), `source` is `vscode`, `cli_version` is the service's (run 2: a 0.167.0 terminal reads 0.169.0).
- The two variables are the service's environment. In the runs here every service session had `socket` set and `override` unset.
- `codex exec` did not give the service its name: with the service started by hand and no session on it, a `codex exec` run (0.173.0) wrote `originator` `codex_exec` and `source` `exec` in its own history file, and a plain terminal started after it wrote `codex-tui` and `vscode`. One run.
- The VS Code extension, from its installed code (26.1120.50957), not run: it starts its own `codex app-server` over stdio with `override` set to `codex_vscode`, not the background service.

## L2 and L3: setup

- The board of #2014's branch (`225979d6`) installed for Codex into the kept test home with `setup-agent.mjs --agent codex --apply`: its hook worker, hook script and board page. That branch does not hold `HOOK_WRITE_FAILED` (#2111).
- **The Stop hook kept `main`'s definition, a 10 s limit**, in place of the branch's 610 s one, so that no hook trust changed. Every end and press below came within 5 s of the wait's start. The wait's own length is the script's (`STEP_WAIT_MS`), not the definition's.
- Codex 0.173.0 `--no-daemon`, the real model, one synthetic question per run, `AGENT_BOARD_CODEX_WAIT_VERSIONS=0.173.0`, the board started with `--serve --no-open --no-codex-send`.
- The board page was played by a script: it took the token the page is served with, said it had focus, and pressed the answer with the request the board takes for a question card. No browser drew the page; "the card" below is the state and line the page's data gave for the answer. A few lines preloaded into the board's process logged its message requests and saved message states, and changed nothing.
- Every changed setup file was put back byte for byte.

## L2: end Codex alone during a wait, then press

| Run | Codex ended, after the wait began | The board saw the wait's connection close | Processes under `codex.exe` | The press afterwards | 50 s later |
|---|---|---|---|---|---|
| 1 | 0.8 s | 19 ms later | not asked one by one | taken, queued | queued, never claimed |
| 2 | 1.1 s | 20 ms later | all 11 gone 50 ms later, among them the PowerShell that runs the hook command and the Node processes of the board's hook | taken, queued | queued, never claimed |

Only `codex.exe` was ended, by its process id. The card read "Queued · at its next turn". The hook did not outlive Codex, so there was no write to Codex's closed pipe to fail. Why the processes end with it was not looked into. The card of the ended session still offered the answer; what becomes of the queued answer later was not followed.

## L3: press during a wait, through the installed hook

One run. Times are from the start of the wait.

| Time | Event | The card |
|---|---|---|
| 0.5 s | answer pressed; the wait claims it | "Queued · now" |
| 0.6 s | the script marks it printed and closes the wait; the board saves `HOLDER_LOST` | "Unsure · nobody took it · check its window" |
| 1.0 s | the hook worker's accept arrives | "Delivered" |
| 3.0 s | the next `Stop` reads the ACK | "Read" |

So item 3 of #2030 is a flash of Unsure, with its alert tone, for about 0.4 s, and then the true state. Row W4 (never Unsure on the way) is not met on #2014's branch as it stands; the rule for it is #2030's item 3, and the rows go in #2014.

Two earlier tries of L3 measured nothing, both faults of the script that played the page: one asked the board without the page's token, and one pressed the card of the try before it.

## For #2014: a wait for a service-run session

Slice 2 of #2030 changes no production code (maintainer, 2026-12-02): the wait is for a `--no-daemon` terminal, and a plain terminal keeps the daemon receiver, which starts a turn once its turn has ended. Whether a service-run session should wait too is the owner's call when #2014's park is lifted. What it would take:

1. Reading such a session as the CLI is a few lines in `codexSurface`, but the same function gates `main`'s turn-start and `Stop` step-end hand-overs, so both would switch on for every plain terminal session.
2. The daemon receiver already serves those sessions, on the surface `Codex daemon`. A hook reading `CLI` cannot claim a message saved there (`claimMessages`), and its mailbox sits beside the live connection: which one takes which message needs a rule.
3. The step-end live record ([2026-11-26](2026-11-26-codex-cli-stop-live.md)) ran with `--no-daemon`; a service-run hook has none.
4. A wait would run inside the service, which outlives a closed terminal, so ending Codex means something else there.
5. A version check on `cli_version` reads the service's version, so a 0.167.0 terminal beside a newer service would pass it.

Two ways to do it: give the wait its own check and let a service-run `Stop` claim `Codex daemon` messages, or read service-run sessions as the CLI. Either needs an issue, a case table and a live record of its own.

## Not covered

- The VS Code extension run live, a session created on the service by a client other than a terminal, `codex exec` or the board's version probe (an SDK or MCP client), the wait under the branch's 610 s hook definition, closing the terminal window or Ctrl+C during a wait, a press from a browser's page, Linux and macOS.
