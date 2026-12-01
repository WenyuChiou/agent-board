# Antigravity CLI (`agy`): the turn-end hold ends when the person stops the turn or sends their own text (#2045, A2 rerun)

Date: 2026-11-30. Part of #2045 (`docs/dev/plan-0.26.0.md`, L6). Board built from this branch with the log check; a later
commit only made the hold read the newest part of the log and keep a taken turn taken, which the tests cover. This reruns the A2
table (#2045, the owner's option (a)) on the change: the hold ends, and claims nothing, once agy's log or the conversation's
database says the turn was taken.

## Host

- Windows 11, Node 24.14.0, Antigravity CLI (`agy`) 1.5.20, interactive TUI.
- An isolated throwaway test home (`HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR` pointed
  into a temporary folder), hooks installed with `agent-board setup --agent antigravity --apply`. agy's first-run screens were
  passed in the A2 run, with data sharing unchecked.
- agy ran in a pseudo console driven by a small script that typed a synthetic prompt (`Do not run any command or tool. Ask me
  this one question and nothing else: Blue or green?`) and then the key under test, 1.5 s after the hold showed.
- A script stood in for an open board page: it asked `GET /api/board` about every 0.25 s with `x-board-visible: 1` and a page
  id, wrote down the card's line, the board's live holds, the answer's status and the size and write time of the
  conversation's `.db-wal`, and sent the answer `Blue` 3 s after the hold showed (1.5 s after the key).
- agy's own log (`cli.log` in its folder, written anew at each start) was copied after each case.

## Run

Times are seconds after the key under test, from the driver's key time, agy's log and the stand-in's samples. They are upper
bounds: the driver's clock starts a little after the case's, and each sample is up to about 0.4 s late.

| During the hold, the person… | agy's log | Conversation database | Hold ended | The board's answer |
|---|---|---|---|---|
| does nothing (control) | nothing new | unchanged | handed the answer over | **delivered**: the model replied with its `ACK` line (`acknowledged`) |
| presses Esc | `Cancelling in-progress response for conversation …` within 0.5 s | unchanged while the stand-in watched | within 1 s | **queued** for the next turn |
| presses Ctrl+C | the same line within 0.4 s | changed about 16 s later | within 1 s | **queued** for the next turn |
| types and presses alt+m (send now) | `Forwarding mid-turn user message immediately to conversation …` within 0.4 s | unchanged | within 0.6 s | not handed to agy: the hold had ended; the stand-in's send then got `409 Conflict` from the board (its reason was not recorded), so nothing was queued |
| types and presses Enter (queue) | only the typed input line | unchanged | handed the answer over | **delivered**, then the queued text ran (`acknowledged`) |

Result: **PASS** for the A2 table. No answer was handed to a turn the person had stopped, and the answers the hold took in the
control and Enter cases were acknowledged.

## Why the log as well as the database

The first reruns of this branch watched only the database (the change before the log check). In the four Esc and Ctrl+C
presses where its write time was taken, agy wrote the database 1.0 to 1.3 s after the key, so an answer the hold claimed in
that second would still have gone to a stopped turn, and alt+m never changed the database while the hold waited. agy's log
names the conversation and was written within 0.5 s of the key each time. A wait before each hand-over would not have helped: the second without a signal only
moves with the wait. The hold keeps the database check as well, for an agy whose log reads differently.

## Found on the way

- In the alt+m case before this change (hold still live), the model saw both the person's text and the hold's answer: its
  status read that a stop hook had sent a board message, and it then noted a conflict between the hook's `ACK` request and the
  person's instruction to reply with one word, so the answer stayed `accepted`, never `acknowledged`. The A2 run had the
  answer dropped after alt+m when a stand-in hook printed it about 10 s later. Ending the hold at alt+m covers both.
- The first try of this rerun had the model run the board's report command from the instructions agy loads; it waited 2 min
  40 s. The prompt now says not to run any command or tool.
