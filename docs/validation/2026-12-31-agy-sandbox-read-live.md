# agy's sandbox refuses to read the board script (#2549)

Date: 2026-12-31. Verdict: **the report reaches the board with no press.** The report command may not open the board script, so it prints one line of its own, and the conversation's next hook puts the report on the board.

## Versions

- agy (Antigravity CLI) 1.6.7 in its terminal interface (`agy -i`), default model, Windows 11 build 10.0.26300.
- Node v24.14.0.
- The kept test home of `docs/validation/PARITY-CHECKLIST.md`. Its agy settings hold no sandbox key and no permission key. agy started in its auto mode by itself ("Auto mode: edits & safe commands auto-approved").
- The board was installed twice with the Antigravity setup: from `main` (aa747cbf), and from this pull request's code (ec5888fc).

The prompt was the same both times but for a number in the names: use the board's report command once, with a synthetic plan of one done step and one `[?]` question, state `waiting`, then stop. One turn each.

## Results

| | `main` | This pull request |
|---|---|---|
| The report command | Exit code 1, `Error: EPERM: operation not permitted, open` on the board script | Exit code 0, one line that starts with `AGENT_BOARD_UNCHECKED_V1`, then `{"kept":true}` |
| A prompt from agy to allow the command | None | None |
| What agy said at the end | The report failed because of a file permission | The plan was reported |
| The board | The plan is not there | The plan's title and both steps, state `waiting` |
| The question | No card | A card under `needs` in the board's `--json` |
| `reportedAt` in the session record | None | The time in the line |

On `main` the model stopped after the failure, as the prompt asked for one try. In the sitting of 2026-12-16 (agy 1.5.31) it tried again another way, and that try stopped at agy's own "Run this command?" prompt.

## Also seen

agy's last reply repeated the plan, with the line `- [?] Synthetic question ten?` in a code mark of its own at its end. The board read that line as a second question, `] Synthetic question ten?`, and showed two cards. The reader of closing questions does that on `main` too; it is #2895.

## Not shown

- The Antigravity desktop app.
- macOS and Linux: the CI tests refuse the read with file permissions instead.
- A board connected by the Claude Code plugin's connector: a test covers it, no live turn.
