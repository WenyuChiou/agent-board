# Antigravity CLI (`agy`): the turn-end hold ends when the person stops the turn or sends their own text (#2045, A2 rerun)

Date: 2026-11-30. Part of #2045 (`docs/dev/plan-0.26.0.md`, L6). Board built from this branch at d65189e0, the first review
round's fix: the hold reads every line agy logs after the hook starts and holds only while it can read the log. A later commit
only makes the hold not start when the turn was taken during the hook's first mailbox look, which the tests cover. This reruns
the A2 table (#2045, the owner's option (a)) on the change: the hold ends, and claims nothing, once agy's log or the
conversation's database says the turn was taken.

## Host

- Windows 11, Node 24.14.0, Antigravity CLI (`agy`) 1.5.20, interactive TUI.
- An isolated throwaway test home (`HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR` pointed
  into a temporary folder), hooks installed with `agent-board setup --agent antigravity --apply`. agy's first-run screens were
  passed in the A2 run, with data sharing unchecked.
- agy ran in a pseudo console driven by a small script that typed a synthetic prompt (`Do not run any command or tool. Ask me
  this one question and nothing else: Blue or green?`) and then the key under test, 1.5 s after the hold showed. The script
  closed agy 25 s after the key.
- A script stood in for an open board page: it asked `GET /api/board` about every 0.25 s with `x-board-visible: 1` and a page
  id, wrote down the card's line, the board's live holds, the answer's status and the size and write time of the
  conversation's `.db-wal`, and sent the answer `Blue` through the board's own `POST /api/act` 3 s after the hold showed
  (1.5 s after the key).
- agy's own log (`cli.log` in its folder, written anew at each start) was copied after each case.

## Run

Times are seconds after the key under test, from the driver's key time, agy's log and the stand-in's samples. They are upper
bounds: the driver's clock starts a little after the case's, and each sample is up to about 0.4 s late.

| During the hold, the person… | agy's log | Conversation database | Hold ended | The board's answer |
|---|---|---|---|---|
| does nothing (control) | nothing new | unchanged | handed the answer over | **delivered** (`accepted`); the model was still working on it when the script closed agy |
| presses Esc | `Cancelling in-progress response for conversation …` within 0.4 s | changed within 0.6 s | within 0.8 s | **queued** for the next turn |
| presses Ctrl+C | the same line within 0.4 s | unchanged while the stand-in watched | within 1 s | **queued** for the next turn |
| types and presses alt+m (send now) | `Forwarding mid-turn user message immediately to conversation …` within 0.5 s | unchanged | within 0.6 s | **queued** for the next turn while the model answered the person's text; taken when the script closed agy (below) |
| types and presses Enter (queue) | only the typed input line | unchanged | handed the answer over | **delivered**, then the queued text ran (`acknowledged`) |

Result: **PASS** for the A2 table. No answer was handed to a turn the person had stopped or taken over, and the answers the
hold took in the control and Enter cases were delivered.

The run on the build before the review round (f3090c61, the log check reading the newest part of the log) gave the same for
all five cases, except that the late send after alt+m got `409 Conflict` from the board twice (its reason was not recorded),
so nothing was queued. In both runs the hold handed nothing to the turn the person had taken over.

## Why the log as well as the database

The first reruns of this branch watched only the database (the change before the log check). In the five Esc and Ctrl+C
presses where its write time was taken (four in those runs, Esc in this one), agy wrote the database 0.6 to 1.3 s after the
key, so an answer the hold claimed in that time would still have gone to a stopped turn; after Ctrl+C in this run it did not
write it at all while the stand-in watched, and alt+m never changed it while the hold waited. agy's log names the
conversation and was written within 0.5 s of the key each time. A wait before each hand-over would not have helped: the time
without a signal only moves with the wait. The hold keeps the database check as well, for an agy whose log reads differently.

## Found on the way

- alt+m, this run: the person's text went into the turn, the model answered it and was still working 25 s later. When the
  script then closed agy, the hook agy ran at the close took the queued answer, and the board showed it `uncertain`. That is
  the hook's first mailbox look meeting an agy that is shutting down, on main before this change; agy's log said
  `Got signal terminated, shutting down` within the same half second. To be filed.
- In the alt+m case before the log check (hold still live), the model saw both the person's text and the hold's answer: its
  status read that a stop hook had sent a board message, and it then noted a conflict between the hook's `ACK` request and the
  person's instruction to reply with one word, so the answer stayed `accepted`, never `acknowledged`. The A2 run had the
  answer dropped after alt+m when a stand-in hook printed it about 10 s later. Ending the hold at alt+m covers both.
- The first try of the earlier rerun had the model run the board's report command from the instructions agy loads; it
  waited 2 min 40 s. The prompt now says not to run any command or tool.
