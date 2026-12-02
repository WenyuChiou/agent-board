# Antigravity CLI (`agy`): an answer sent long after the turn ended reaches the session with nothing typed (#2045)

Date: 2026-12-02. Part of #2045 (`docs/dev/plan-0.26.0.md`, L6, lines 74-75). Board built from this branch, on 1bf341fd.

## What changed

The 30 s turn-end hold (`StopWait`, #1841) let an answer in only while the hold ran, and only while a board page was seen; an
answer sent later waited for the person's next turn. The new hold, `StopHold`, is agy's second `Stop` command with a four-hour
hook timeout, as Grok Build's hold (#1404). It holds while a board runs, with or without a page open, and hands over the
answer the moment it is sent. It ends at once, claiming nothing, when the person presses Esc or Ctrl+C, sends text with alt+m
(#2081's log check), types anything and presses Enter, or quits agy. It does not start while text the person sent as the model
wrote still waits in agy, so their text runs first. `StopWait` stays for configs written before; setup writes `StopHold`.

## Host

- Windows 11, Node 24.14.0, Antigravity CLI (`agy`) 1.5.22, interactive TUI, model in auto mode.
- An isolated throwaway test home (`HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR` in a
  temporary folder), hooks installed with this branch's `scripts/setup-agent.mjs --agent antigravity --apply`: the second
  `Stop` entry reads `--hook-event StopHold` with `timeout: 14400`.
- agy ran in a pseudo console driven by a small script that typed a synthetic prompt (`Do not run any command or tool. Ask me
  this one question and nothing else: Blue or green?`) and then waited, or typed the key under test.
- A script stood in for the board's page without marking it visible (`GET /api/board` with no `x-board-visible` header, about
  every 0.4 s): it wrote down the card's line, the board's live holds and the answer's status, and sent the answer `Blue`
  through the board's own `POST /api/act`. No page was ever seen by the board.
- agy's own log (`cli.log`) and the console output were copied after each case.

## Run

Times are seconds from the moment the stand-in first saw the hold on the board, to within about 0.4 s.

| Case | What the person did | The card | Hold ended | The board's answer |
|---|---|---|---|---|
| late, 120 s | nothing | `now` from the hold's start to the answer | handed the answer over at 122.5 s | **delivered** (`accepted` 2.3 s after the send, `acknowledged` 17.9 s after it); agy went on in the same turn: "…chose Blue." |
| late, 660 s | nothing | `now` from the hold's start to the answer (284 looks, every one answered) | handed the answer over at 662.1 s | **delivered** (`accepted` 2.1 s after the send, `acknowledged` 13.8 s after it); agy went on in the same turn: "…chose Blue." |
| Enter | 5 s into the hold, typed `Reply with only the word six.` and pressed Enter | `now`, then `nextTurn` | within 0.6 s of Enter (agy's `Auto-flush` line), claiming nothing; the person's text ran | sent 3.3 s after Enter: **queued**, then taken at the end of the person's own turn (`accepted` 35 s later), with nothing more typed |
| late, 45 s (final build) | nothing | `now` from the hold's start to the answer | handed the answer over at 47.0 s | **delivered** (`accepted` 1.8 s after the send, `acknowledged` 11.1 s after it) |
| late, 240 s (round 2) | nothing | `now` from the hold's start to the answer | handed the answer over at 241.4 s | **delivered** (`accepted` 1.8 s after the send, `acknowledged` 16.4 s after it); agy called its model again 11 s after the send |
| agy killed (final build) | 4 s into the hold, agy's process was ended outright (`Stop-Process -Force`), so agy logged nothing | `now`, then `nextTurn` 1.6 s after the kill | the hold ended itself: the card turned within 1.6 s, before the 6 s a hold that dies without its end word takes (`HOLD_ALIVE_MS`), and no hook process named `StopHold` was left 3 s after the kill (one before) | sent 4.2 s after the kill: **queued** for the next turn |
| queued | typed and sent `Reply with only the word six.` while the model still wrote its question | `nextTurn` throughout | the hold never started | the person's queued text ran (`Auto-flush`); the stand-in's send 20 s after the question showed got `409 Conflict` from the board (its reason was not recorded) |

The 120 s, 660 s and queued rows ran on the branch's logic before the agy process check, with a temporary trace that only
wrote each look's result to a file; in both, agy folded its write-ahead log 26 s into the hold (below), and the hold watched
on. The rows marked final build ran on the pull request's head logic, without the trace: the hold reads agy's processes
through the hook worker and Windows' process table before it starts, and still started and delivered. The round 2 row ran
on the head after the first review's fixes (0dfc8b65), with the card line that says what the hold waits for. The Enter row ran on
an earlier build of the branch; the changes after it (below) do not touch the Enter path.

Result: **PASS**. Answers sent 2 and 11 minutes after the hold started reached the agy session with nothing typed in agy,
and the hold never kept the person's own text waiting.

## What the person sees

- **agy's own screen** during the 11-minute hold (the 660 s row, from the console recording): agy's spinner, cycling its own
  words `Working…`, `Loading…` and `Generating…`, with `esc to cancel` at the bottom; the prompt box stays open, and text
  typed there and sent with Enter ends the hold (the Enter row). agy shows nothing of the board; the hook cannot change that.
- **The board's card**, while the hold looks: one line, "It is waiting for your answer here, and typing in its window ends the
  wait." (and the same in zh-TW and zh-CN); once the hold ends, the next turn's line again.
- **The hold's processes** (the 240 s row, sampled every 30 s, eight samples): the board script process the hook runs used
  1.2 s of CPU over the 210 s between the first and last samples, about 0.6 % of one core (one look a second), and its
  memory stayed at 72-74 MB; the hook worker above it (Node, 56 MB) and the `cmd` agy started it through (8 MB) used no
  more CPU after they started. None of the three had a window. The hold does not outlive agy: the killed row above.

## What the live runs found on the way

Each was fixed on this branch before the run above and is pinned by a test in `tests/antigravity-stop-route.test.mjs`.

- **No page, no hold.** The board's `/api/ping` answers `pageAgo: null` when no page has loaded yet; the first build read that
  as no board and never started the long hold. The hold now needs only a board that answers.
- **agy folds its write-ahead log.** About 26 s into a quiet hold, with no key pressed, agy folded the conversation's `.db-wal`
  into its database (the `.db-wal` went or shrank and the database grew). The short hold reads any database change as the turn
  taken; the long hold watches on from such a fold and still ends on any other change.
- **Queued text.** Text sent with Enter while the model writes waits in agy until the `Stop` hooks end; agy logs
  `HandleUserInput called with text:` for it and `Auto-flush: sending …` or `Forwarding … user message …` when it passes it on.
  The first build held over such text, so it would have waited for hours. The long hold now does not start while agy's log
  shows text not yet passed on.
- **agy killed outright.** agy ended by Task Manager or a crash logs nothing, while the hook worker it started goes on. The
  hold now also watches the process the hook worker was started from (on Windows the `cmd` agy runs hooks through) and its
  parent, agy, read once before it starts, and ends, claiming nothing, once either is gone (the row above).
- **A slow first look.** On one run the board registered the hold but answered its first look after more than 250 ms, so the
  hold ended at once. The long hold's looks now wait up to 1 s while more than a minute is left, and the hold ends on the third
  look in a row the board does not answer.

## Not covered

- Esc, Ctrl+C and alt+m during the long hold were not rerun live: they end it through the same log check as the 30 s hold,
  checked live in `2026-11-30-antigravity-agy-hold-cancel-live.md`, and the tests cover them for `StopHold`.
- A board restarted during the hold, and a hold left to its full four hours.
- The card's line was checked by the tests in three languages, not read off a live page (the stand-in records the route).
- The editor and the desktop app never hold; their routes did not change.
