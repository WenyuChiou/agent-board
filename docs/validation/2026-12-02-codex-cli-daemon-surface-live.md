# Codex CLI beside the background service: what a hook sees, live check, 2026-12-02

Live check L1 of #2030. Verdict: **a plain `codex` terminal session runs its hooks inside Codex's background service, and `main` reads its surface as unknown.** Nothing the hook is given tells that session from another client of the same service. A `--no-daemon` terminal reads as the CLI. No session ids, tokens or home-folder paths are written here.

## Setup

- Windows 11 10.0.26300, Node 24.14.0, `main` at `6bc46da8`. The kept test home ([PARITY-CHECKLIST.md](PARITY-CHECKLIST.md)), with `CODEX_SQLITE_HOME` pointed into it; the real model, one one-word synthetic prompt per session, each session in its own console window.
- Codex 0.169.0 (the copy in the test home's service packages), 0.167.0 (the npm install) and 0.173.0. Starting the service by hand before run 3, Codex's own updater moved the test home's service copy from 0.169.0 to 0.173.0.
- Capture: a few lines put at the top of the installed board hook script recorded the hook's `CODEX_*` and `AGENT_BOARD_*` variable names, the two surface variables and the parent processes. The script was restored byte for byte; the hook command Codex trusts and `config.toml` did not change.

## Runs

`override` is `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`, `socket` is `CODEX_DAEMON_SHUTDOWN_SOCKET`. The middle columns are the history file's first record.

The last column is `main`'s `codexSurface` applied to the recorded values.

| Run | How the session started | `originator` | `source` | `cli_version` | override | socket | `main` reads |
|---|---|---|---|---|---|---|---|
| 1 | 0.169.0 `codex`, no service running: the terminal started it | `codex-tui` | `vscode` | 0.169.0 | unset | set | unknown |
| 2 | 0.167.0 `codex` while run 1's 0.169.0 service ran | `codex-tui` | `vscode` | 0.169.0 | unset | set | unknown |
| 3 | service started by `codex app-server daemon start`, then asked its version by the board's own `readDaemonVersion`, then 0.173.0 `codex` | `agent-board-codex-receiver` | `vscode` | 0.173.0 | unset | set | unknown |
| 4 | 0.173.0 `codex --no-daemon` | `codex-tui` | `cli` | 0.173.0 | unset | unset | CLI |

**Which process runs the `Stop` hook:** in runs 1 to 3 the service (`codex app-server --listen unix:// --managed-daemon`), through `powershell.exe -NoProfile -Command`; in run 4 the terminal's own `codex.exe`, the same way. `UserPromptSubmit` ran the same way in every run.

## What it shows

- The three history fields of a service session belong to the service, not the terminal: `originator` is the name its first client gave (run 3: the board's own version probe), `source` is `vscode`, `cli_version` is the service's (run 2: a 0.167.0 terminal reads 0.169.0).
- The two variables are the service's environment. In the runs here every service session had `socket` set and `override` unset.
- The VS Code extension, from its installed code (26.1120.50957), not run: it starts its own `codex app-server` over stdio with `override` set to `codex_vscode`, not the background service.

## Not covered

- L2 and L3, the VS Code extension run live, a client other than a terminal creating a session on the service, Linux and macOS.
